import {
  markProjectHardDeletionStarted,
  startProjectHardDeletion,
  startAccountHardDeletion,
} from "@/server/engine/hard-delete";
import { z } from "zod";
import { tasks } from "@/server/db/schema";
import { handleRepoFetchDue, REPO_FETCH_DUE_DEADLINE_MS } from "@/server/engine/repo-fetch-due";
import { sendPinnedTaskFetchRepo } from "@/server/engine/repo-fetch";
import { resolveRepoRuntimeTarget, sendRepoRuntimeCommand } from "@/server/engine/repo-runtime";
import * as remoteCredentials from "@/server/git/remote-credentials";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import {
  defineDispatchOwnerPolicy,
  defineDispatchPolicy,
  executeDispatchPolicy,
  PINNED_PR_POLICY,
  validateDispatchPolicy,
} from "@/server/runtime/dispatch-policy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { FIXTURE_GIT_ROUTE, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { must } from "../helpers/assert";
import fixture from "../../../runtime/tests/fixtures/commands/configure-toolchains.json";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import {
  agents,
  projectGitRemotes,
  projects,
  runtimes,
  runtimeToolchains,
} from "@/server/db/schema";
import * as toolchainsSync from "@/server/runtime/toolchains-sync";
import { newWireCommandId } from "@/server/runtime/command-id";
import { seedAccount, sealTestSecret, seedProjectGitToken } from "../helpers/secrets";
import { inspect } from "node:util";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { createGitProviderForSnapshot } from "@/server/git/provider";
import { selectRuntimeForProviderOp } from "@/server/engine/runtime-pinning";
import { gitTransportTokenBinding } from "@/lib/sealed-secret";
import { type RawData as WsRawData } from "ws";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  fetchRepoCommand,
  cleanWorktreeCommand,
  pruneBranchesCommand,
  sendRuntimeCommand,
  spawnAgentCommand,
  opencodeAuthCommand,
} from "@/server/runtime/commands";
import {
  resetRuntimeConnectionsForTests,
  authorityForRuntime,
  markRuntimeDraining,
  markRuntimeReady,
  sendCommandWithAckLocal,
} from "@/server/runtime/connection";
import {
  MCP_STDIO_CAPABILITY,
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  PINNED_PUBLICATION_CAPABILITY,
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  REPOSITORY_EDITOR_READS_CAPABILITY,
  providerOperationCapability,
  GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
  SPAWN_CONTINUE_INPUT_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  WORKSPACE_CLEAN_TIMEOUT_SECS,
  controlPlaneToRuntimeMessageSchema,
  type CommandAckMessage,
  type ControlPlaneToRuntimeMessage,
  HOST_RUNTIME_CAPABILITIES,
  TOOLCHAINS_CAPABILITY,
  configureToolchainsAckResultSchema,
  OPENCODE_AUTH_CAPABILITY,
  opencodeAuthListResultSchema,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
  PRUNE_BRANCHES_CAPABILITY,
  pruneBranchesResultSchema,
} from "@/server/runtime/protocol";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { socketOwnerTestReplicas } from "../helpers/replica";

describe("runtime command dispatch", () => {
  beforeEach(() => {
    resetRuntimeConnectionsForTests();
  });

  function wsRawToUtf8(raw: WsRawData): string {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    return Buffer.concat(raw).toString("utf8");
  }

  async function connect(
    port: number,
    runtimeId: string,
    apiKey: string,
    capabilities: string[],
    instanceId = TEST_RUNTIME_INSTANCE_ID,
  ): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          instanceId,
          connectionId: crypto.randomUUID(),
          runtimeId,
          apiKey,
          version: "test",
          availableAdapters: [],
          capabilities,
        }),
      ),
    );
    await ws.waitForAdmission();
    return ws;
  }

  it("removes Git PAT ACK diagnostics before command telemetry or provider errors", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    const exporter = new InMemorySpanExporter();
    const sdk = new NodeSDK({
      autoDetectResources: false,
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnLog = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const infoLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    sdk.start();
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, { accountId });
      const ws = await connect(server.port, runtimeId, apiKey, []);
      const current = authorityForRuntime(runtimeId);
      if (!current) throw new Error("Missing runtime authority");
      markRuntimeReady(runtimeId, current.connectionId, current.activeConnectionSeq);

      const secret = "sentinel-must-not-leak-from-verification-ack";
      const otherDiagnostic = "legacy-probe-ack-error";
      const verificationDiagnostics = {
        errorClass: "worktree_git_failed",
        errorCode: "workspace_cleanup_in_progress",
      } satisfies Pick<CommandAckMessage, "errorClass" | "errorCode">;
      let commands = 0;
      const gitlabProof = {
        gitProvider: "gitlab",
        repoId: "7",
        repoUrl: "https://gitlab.example/o/r",
        owner: { userId: "42", login: "owner", email: null },
        expiresAt: "2030-01-01T00:00:00Z",
        membershipExpiresAt: "2029-12-01T00:00:00Z",
      };
      let mode: "reject" | "outer" | "typed" | "verified" = "reject";
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!parsed.success || parsed.data.command.type !== "ProviderOp") return;
        const { commandId, command } = parsed.data;
        commands++;
        const verification = command.op.type === "verifyGitPatRepository";
        const accepted = verification && mode !== "reject";
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId,
            accepted,
            error: verification ? secret : otherDiagnostic,
            ...(verification
              ? {
                  ...verificationDiagnostics,
                  result:
                    mode === "typed"
                      ? { ok: true, value: { denied: "public_write_unverified" } }
                      : mode === "verified"
                        ? { ok: true, value: gitlabProof }
                        : {
                            ok: false,
                            error: { class: "unauthorized", message: secret, diagnostic: secret },
                          },
                }
              : {}),
          }),
        );
      });

      const repoUrl = "https://github.com/o/r";
      const { envelope } = await sealTestSecret(
        db,
        accountId,
        "sample-verification-pat",
        gitTransportTokenBinding(repoUrl),
      );
      const provider = await createGitProviderForSnapshot(db, {
        accountId,
        provider: "github",
        repoUrl,
        envelope,
      });
      const failures = [];
      for (const reply of ["reject", "outer"] as const) {
        mode = reply;
        const rejected = provider.verifyGitPatRepository("7");
        await expect(rejected).rejects.toThrow("Git PAT verification did not complete");
        await expect(rejected).rejects.toMatchObject({ errorClass: "transient" });
        const failure = await rejected.catch((error: Error) => error);
        expect(failure).toBeInstanceOf(Error);
        if (failure instanceof Error) expect(failure.cause).toBeUndefined();
        failures.push(failure);
      }
      mode = "typed";
      await expect(provider.verifyGitPatRepository("7")).resolves.toEqual({
        denied: "public_write_unverified",
      });
      const { envelope: gitlabEnvelope } = await sealTestSecret(
        db,
        accountId,
        "sample-gitlab-pat",
        gitTransportTokenBinding(gitlabProof.repoUrl),
      );
      const gitlab = await createGitProviderForSnapshot(db, {
        accountId,
        provider: "gitlab",
        repoUrl: gitlabProof.repoUrl,
        envelope: gitlabEnvelope,
      });
      mode = "verified";
      await expect(gitlab.verifyGitPatRepository("7")).resolves.toEqual(gitlabProof);

      const httpRepoUrl = "http://gitlab.example/o/r";
      const { envelope: httpEnvelope } = await sealTestSecret(
        db,
        accountId,
        "sample-http-pat",
        gitTransportTokenBinding(httpRepoUrl),
      );
      const httpProvider = await createGitProviderForSnapshot(db, {
        accountId,
        provider: "gitlab",
        repoUrl: httpRepoUrl,
        envelope: httpEnvelope,
      });
      await expect(httpProvider.verifyGitPatRepository()).rejects.toThrow(
        "requires an HTTPS repository",
      );
      expect(commands).toBe(4);

      await expect(
        sendRuntimeCommand(runtimeId, {
          type: "ProviderOp",
          provider: "github",
          repoUrl,
          authScheme: "github_token",
          token: envelope,
          deadlineMs: 2000,
          op: { type: "probe" },
        }),
      ).rejects.toThrow(otherDiagnostic);
      expect(commands).toBe(5);

      const spans = exporter.getFinishedSpans();
      const sendSpans = spans.filter(
        (span) =>
          span.name === "ws.runtime.send" && span.attributes["command.type"] === "ProviderOp",
      );
      const commandSpans = spans.filter(
        (span) =>
          span.name === "ws.runtime.command" && span.attributes["command.type"] === "ProviderOp",
      );
      expect(sendSpans).toHaveLength(5);
      expect(commandSpans).toHaveLength(5);
      expect(
        commandSpans.some((span) => span.status.message?.includes("Git PAT verification rejected")),
      ).toBe(true);
      expect(sendSpans.some((span) => span.attributes["ack.error"] === otherDiagnostic)).toBe(true);
      for (const span of [...sendSpans, ...commandSpans])
        expect(JSON.stringify([span.attributes, span.status, span.events])).not.toContain(secret);
      expect(inspect(failures, { depth: null })).not.toContain(secret);
      expect(
        inspect([errorLog.mock.calls, warnLog.mock.calls, infoLog.mock.calls], { depth: null }),
      ).not.toContain(secret);
    } finally {
      errorLog.mockRestore();
      warnLog.mockRestore();
      infoLog.mockRestore();
      await sdk.shutdown();
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  describe("ConfigureToolchains synchronization", () => {
    const retainedUrl = "https://example.test/org/retained.git";
    const retainedOwner = {
      provider: "gitlab",
      forgeOrigin: "https://example.test",
      repositoryId: "17",
    } as const;

    it("includes retired remotes without needing a verified agent snapshot", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { accountId, projectId, coordinator } = await scaffoldTask(db, {
          withWorker: false,
          repository: {
            repoUrl: retainedUrl,
            forgeRepoId: retainedOwner.repositoryId,
            defaultBranch: "stable",
          },
        });
        const { runtimeId } = await createTestRuntime(db, { accountId });
        const read = () => toolchainsSync.readToolchainsConfiguration(db, runtimeId);
        await db
          .update(projects)
          .set({ taskDataRetentionDays: 9 })
          .where(eq(projects.id, projectId));
        await db
          .update(agents)
          .set({
            runtimeId,
            executionRepo: null,
            worktreePath: "",
          })
          .where(eq(agents.id, coordinator.id));
        expect(await read()).toMatchObject({ repoRetentionDays: [], retentionComplete: true });
        const remote = must(
          await defaultProjectRemote(db, { accountId, projectId }),
          "missing retention fixture attachment",
        );
        await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
        await db.transaction((tx) => retireProjectRemote(tx, remote, "retired"));
        const repoRetentionDays = [{ repoUrl: retainedUrl, verifiedOwner: retainedOwner, days: 9 }];
        await db
          .update(agents)
          .set({ worktreePath: "/retained" })
          .where(eq(agents.id, coordinator.id));
        expect(await read()).toMatchObject({ repoRetentionDays, retentionComplete: false });
        await db
          .update(agents)
          .set({
            executionRepo: { kind: "scratch", projectId, readOnly: false },
          })
          .where(eq(agents.id, coordinator.id));
        expect(await read()).toMatchObject({ repoRetentionDays, retentionComplete: true });
        await db
          .update(agents)
          .set({
            executionRepo: {
              kind: "git",
              projectId,
              readOnly: false,
              gitProvider: "gitlab",
              defaultBranch: "stable",
              repoUrl: retainedUrl,
            },
          })
          .where(eq(agents.id, coordinator.id));
        expect(await read()).toMatchObject({ repoRetentionDays, retentionComplete: true });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("aggregates an exact URL and owner without merging colliding paths or replacement repositories", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const first = "https://example.test/org/a-b/c";
        const second = "https://example.test/org/a/b-c";
        const a = await scaffoldTask(db, {
          withWorker: true,
          repository: { repoUrl: first, forgeRepoId: "17" },
        });
        const b = await scaffoldTask(db, {
          withWorker: false,
          repository: { repoUrl: second, forgeRepoId: "18" },
        });
        const replacement = await scaffoldTask(db, {
          withWorker: false,
          repository: { repoUrl: first, forgeRepoId: "19" },
        });
        const { runtimeId } = await createTestRuntime(db, { accountId: a.accountId });
        const scopes = [
          { task: a, url: first, id: "17", days: null },
          { task: b, url: second, id: "18", days: 7 },
          { task: replacement, url: first, id: "19", days: 12 },
        ];
        for (const { task, url, id, days } of scopes) {
          // Project settings may change while a parked agent retains its exact owner.
          await db
            .update(projects)
            .set({ taskDataRetentionDays: days })
            .where(eq(projects.id, task.projectId));
          await db
            .update(agents)
            .set({
              runtimeId,
              executionRepo: {
                kind: "git",
                projectId: task.projectId,
                repoUrl: url,
                effectiveRepoUrl: url,
                defaultBranch: "main",
                gitProvider: "gitlab",
                readOnly: false,
                verifiedOwner: { ...retainedOwner, repositoryId: id },
              },
            })
            .where(eq(agents.taskId, task.taskId));
        }

        const config = await toolchainsSync.readToolchainsConfiguration(db, runtimeId);
        expect(config.repoRetentionDays).toEqual([
          { repoUrl: first, verifiedOwner: retainedOwner, days: null },
          { repoUrl: first, verifiedOwner: { ...retainedOwner, repositoryId: "19" }, days: 12 },
          { repoUrl: second, verifiedOwner: { ...retainedOwner, repositoryId: "18" }, days: 7 },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([
      ["unsafe", "https://user:fixture-secret@example.test/org/retained"],
      ["unsafe", "https://example.test/org/retained?token=fixture-secret"],
      ["quarantined", retainedUrl],
      ["conflicted", retainedUrl],
    ])("omits a %s remote without logging its URL", async (state, repoUrl) => {
      const { db, pglite } = await createTestDatabase();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const task = await scaffoldTask(db, {
          withWorker: false,
          repository: { repoUrl: retainedUrl, forgeRepoId: retainedOwner.repositoryId },
        });
        const remote = must(
          await defaultProjectRemote(db, task),
          "missing retention fixture attachment",
        );
        const { runtimeId } = await createTestRuntime(db, { accountId: task.accountId });
        await db
          .update(agents)
          .set({
            runtimeId,
            executionRepo: {
              kind: "git",
              projectId: task.projectId,
              readOnly: false,
              gitProvider: "gitlab",
              defaultBranch: "stable",
              repoUrl: retainedUrl,
            },
          })
          .where(eq(agents.id, task.coordinator.id));
        await db
          .update(projectGitRemotes)
          .set({
            repoUrl,
            ...(state === "quarantined" ? { state, isDefault: false } : {}),
            ...(state === "conflicted" ? { repositoryConflictRevision: crypto.randomUUID() } : {}),
          })
          .where(eq(projectGitRemotes.id, remote.id));
        expect(await toolchainsSync.readToolchainsConfiguration(db, runtimeId)).toMatchObject({
          repoRetentionDays: [],
          retentionComplete: false,
        });
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0]?.[1]).toMatchObject({
          invalidRemotes: { count: 1, ids: [remote.id] },
        });
        expect(inspect(warn.mock.calls)).not.toContain("fixture-secret");
      } finally {
        warn.mockRestore();
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects physical bucket entries and an ownerless repository policy", () => {
      const envelope = {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command",
        commandId: newWireCommandId(),
      };
      for (const repoRetentionDays of [
        [{ repo: "example.test-org-retained", days: 7 }],
        [{ repoUrl: retainedUrl, days: 7 }],
      ]) {
        expect(
          controlPlaneToRuntimeMessageSchema.safeParse({
            ...envelope,
            command: {
              type: "ConfigureToolchains",
              toolchains: [],
              repoRetentionDays,
              retentionComplete: true,
            },
          }).success,
        ).toBe(false);
      }
    });

    const outcomes = fixture.ackResults.map((result) =>
      configureToolchainsAckResultSchema.parse(result),
    );
    function ackOutcome(outcome: "applied" | "alreadyApplied" | "ignored" | "late") {
      const result = outcomes.find((entry) => entry.outcome === outcome);
      if (!result) throw new Error(`Missing fixture outcome ${outcome}`);
      return result;
    }
    function authority(runtimeId: string) {
      const current = authorityForRuntime(runtimeId);
      if (!current) throw new Error("missing socket authority");
      return current;
    }
    function ackCommand(
      ws: WebSocket,
      commandId: string,
      result: ReturnType<typeof ackOutcome> | null,
    ) {
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId,
          accepted: result !== null,
          ...(result === null ? { error: "configure failed" } : { result }),
        }),
      );
    }
    function collectCommands(ws: WebSocket, chooseAck: () => ReturnType<typeof ackOutcome> | null) {
      const sent: ControlPlaneToRuntimeMessage[] = [];
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!parsed.success || parsed.data.command.type !== "ConfigureToolchains") return;
        sent.push(parsed.data);
        ackCommand(ws, parsed.data.commandId, chooseAck());
      });
      return sent;
    }

    function awaitConfigureCommand(ws: WebSocket) {
      const observed = Promise.withResolvers<ControlPlaneToRuntimeMessage>();
      function observe(raw: WsRawData) {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!parsed.success || parsed.data.command.type !== "ConfigureToolchains") return;
        ws.off("message", observe);
        observed.resolve(parsed.data);
      }
      ws.on("message", observe);
      return observed.promise;
    }

    it.each(["applied", "terminal-first", "lost-ack"] as const)(
      "projects the %s path and clears status only after a new runtime boot",
      async (mode) => {
        const { db, pglite } = await createTestDatabase();
        const server = await startRuntimeWsTestServer();
        const sync = vi.spyOn(toolchainsSync, "sendConfigureToolchains");
        try {
          const { runtimeId, apiKey } = await createTestRuntime(db, {
            accountId: crypto.randomUUID(),
          });
          const capabilities = [TOOLCHAINS_CAPABILITY];
          const read = async () =>
            (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0];
          const applied = ackOutcome("applied");
          if (applied.outcome !== "applied") throw new Error("fixture missing applied result");
          const { installRunId } = applied;
          const instanceId = TEST_RUNTIME_INSTANCE_ID;
          const ws = await connect(server.port, runtimeId, apiKey, capabilities, instanceId);
          const pending = awaitConfigureCommand(ws);
          ws.send(
            JSON.stringify(
              signalEnvelope(activeAgentsSignal([], authority(runtimeId).connectionId)),
            ),
          );
          const { commandId } = await pending;
          if (mode === "terminal-first") {
            ws.send(
              JSON.stringify(
                signalEnvelope({
                  type: "ToolchainsInstallFinished",
                  installRunId,
                  instanceId,
                  outcome: "ok",
                  waitedAgents: [],
                }),
              ),
            );
            await server.settle();
            expect((await read())?.toolchainsStatus).toBe("ready");
          } else if (mode === "lost-ack") {
            ws.send(
              JSON.stringify(
                signalEnvelope({
                  type: "ToolchainsInstallStarted",
                  installRunId,
                  instanceId,
                }),
              ),
            );
            await server.settle();
            expect((await read())?.toolchainsStatus).toBe("preparing");
          }
          if (mode !== "lost-ack") {
            ackCommand(ws, commandId, applied);
            await sync.mock.results[0]?.value;
          }
          const expectedStatus = mode === "terminal-first" ? "ready" : "preparing";
          const original = await read();
          expect(original).toMatchObject({
            toolchainsStatus: expectedStatus,
            toolchainsInstallRunId: installRunId,
            toolchainsInstanceId: instanceId,
          });
          if (expectedStatus === "preparing")
            expect(original?.toolchainsStartedAt).toBeInstanceOf(Date);
          else expect(original?.toolchainsFinishedAt).toBeInstanceOf(Date);

          const replacement = await connect(
            server.port,
            runtimeId,
            apiKey,
            capabilities,
            instanceId,
          );
          const next = awaitConfigureCommand(replacement);
          replacement.send(
            JSON.stringify(
              signalEnvelope(activeAgentsSignal([], authority(runtimeId).connectionId)),
            ),
          );
          const replacementCommand = await next;
          ackCommand(replacement, replacementCommand.commandId, ackOutcome("alreadyApplied"));
          for (const { value } of sync.mock.results) await value;
          expect(await read()).toMatchObject({
            toolchainsStatus: expectedStatus,
            toolchainsStartedAt: original?.toolchainsStartedAt,
            toolchainsFinishedAt: original?.toolchainsFinishedAt,
          });

          // A different boot may claim the runtime once the existing lease expires.
          await db
            .update(runtimes)
            .set({ connectionLeaseAt: new Date(0) })
            .where(eq(runtimes.id, runtimeId));
          const newInstanceId = crypto.randomUUID();
          await connect(server.port, runtimeId, apiKey, capabilities, newInstanceId);
          expect(await read()).toMatchObject({
            activeInstanceId: newInstanceId,
            toolchainsStatus: null,
            toolchainsStartedAt: null,
            toolchainsFinishedAt: null,
          });
        } finally {
          sync.mockRestore();
          await server.close();
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each([
      { kind: "shared", result: "late" },
      { kind: "dedicated", result: "alreadyApplied" },
    ] as const)(
      "sends on $kind readiness and reconnect, not on duplicate ActiveAgents",
      async ({ kind, result }) => {
        const { db, pglite } = await createTestDatabase();
        const server = await startRuntimeWsTestServer();
        const sync = vi.spyOn(toolchainsSync, "sendConfigureToolchains");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
          const task = await scaffoldTask(db, {
            withWorker: false,
            taskStatus: "created",
            repository: { repoUrl: retainedUrl, forgeRepoId: retainedOwner.repositoryId },
          });
          const { runtimeId, apiKey } = await createTestRuntime(db, {
            accountId: task.accountId,
            assigneeUserId: kind === "dedicated" ? task.userId : undefined,
          });
          await db
            .update(projects)
            .set({ taskDataRetentionDays: 7 })
            .where(eq(projects.id, task.projectId));
          await db
            .update(agents)
            .set({
              runtimeId,
              executionRepo: {
                kind: "git",
                projectId: task.projectId,
                repoUrl: retainedUrl,
                effectiveRepoUrl: retainedUrl,
                defaultBranch: "main",
                gitProvider: "gitlab",
                readOnly: false,
              },
            })
            .where(eq(agents.id, task.coordinator.id));
          if (kind === "dedicated") {
            const unresolved = await scaffoldTask(db, {
              accountId: task.accountId,
              userId: task.userId,
              withWorker: false,
              repository: false,
            });
            await db
              .update(agents)
              .set({
                runtimeId,
                executionRepo: null,
                worktreePath: "/retained",
              })
              .where(eq(agents.id, unresolved.coordinator.id));
          }
          await db
            .insert(runtimeToolchains)
            .values({ runtimeId, tool: "removed-from-registry", version: "1.2.3" });
          const commandIds: string[] = [];
          for (let attempt = 0; attempt < 2; attempt++) {
            const ws = await connect(server.port, runtimeId, apiKey, [TOOLCHAINS_CAPABILITY]);
            const sent = collectCommands(ws, () => ackOutcome(result));
            const current = authority(runtimeId);
            await db
              .update(runtimes)
              .set({ connectedAt: new Date(Date.now() - 60_000) })
              .where(eq(runtimes.id, runtimeId));
            expect(sent).toEqual([]);
            const snapshot = activeAgentsSignal([], current.connectionId);
            ws.send(JSON.stringify(signalEnvelope(snapshot)));
            await server.settle();
            expect(sync).toHaveBeenCalledTimes(attempt + 1);
            await sync.mock.results[attempt]?.value;
            expect(sent.map(({ command }) => command)).toEqual([
              {
                type: "ConfigureToolchains",
                retentionComplete: kind === "shared",
                toolchains: [{ tool: "removed-from-registry", version: "1.2.3" }],
                repoRetentionDays: [
                  { repoUrl: retainedUrl, verifiedOwner: retainedOwner, days: 7 },
                ],
              },
            ]);
            const command = sent[0];
            if (!command) throw new Error("ConfigureToolchains was not sent");
            commandIds.push(command.commandId);
            ws.send(JSON.stringify(signalEnvelope(snapshot)));
            await server.settle();
            expect(sync).toHaveBeenCalledTimes(attempt + 1);
            expect(sent).toHaveLength(1);
          }
          expect(new Set(commandIds).size).toBe(2);
          if (result === "late") {
            expect(warn).toHaveBeenCalledWith(
              expect.stringContaining("ConfigureToolchains returned late"),
            );
          }
        } finally {
          sync.mockRestore();
          warn.mockRestore();
          await server.close();
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("skips an unsupported socket and disallows an explicit send", async () => {
      const { db, pglite } = await createTestDatabase();
      const server = await startRuntimeWsTestServer();
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const ws = await connect(server.port, runtimeId, apiKey, []);
        const sent = collectCommands(ws, () => ackOutcome("alreadyApplied"));
        const current = authority(runtimeId);
        const transaction = vi.spyOn(db, "transaction");
        try {
          markRuntimeReady(runtimeId, current.connectionId, current.activeConnectionSeq);
          await toolchainsSync.sendConfigureToolchains(runtimeId, current, { db });
          expect(transaction).not.toHaveBeenCalled();
          await expect(
            sendRuntimeCommand(
              runtimeId,
              {
                type: "ConfigureToolchains",
                retentionComplete: true,
                toolchains: [],
                repoRetentionDays: [],
              },
              8_000,
              current,
            ),
          ).rejects.toThrow(/does not support required capability/i);
          await server.settle();
          expect(sent).toEqual([]);
        } finally {
          transaction.mockRestore();
        }
      } finally {
        await server.close();
        await destroyTestDatabase(pglite);
      }
    });

    it("retries a query error then rejected acks with capped backoff, fresh IDs, and a frozen list", async () => {
      const { db, pglite } = await createTestDatabase();
      const server = await startRuntimeWsTestServer();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const ws = await connect(server.port, runtimeId, apiKey, [TOOLCHAINS_CAPABILITY]);
        const current = authority(runtimeId);
        await db.insert(runtimeToolchains).values({ runtimeId, tool: "jq", version: "1.7.1" });
        markRuntimeReady(runtimeId, current.connectionId, current.activeConnectionSeq);
        let attempts = 0;
        const sent = collectCommands(ws, () => (++attempts === 7 ? ackOutcome("ignored") : null));
        const transaction = vi
          .spyOn(db, "transaction")
          .mockRejectedValueOnce(new Error("query failed"));
        let time = 60_000;
        const sleep = vi.fn(async (delay: number) => {
          time += delay;
          if (sent.length === 1) {
            await db
              .update(runtimeToolchains)
              .set({ version: "1.8.0" })
              .where(eq(runtimeToolchains.runtimeId, runtimeId));
          }
          if (time > 200_000) throw new Error("sync did not stop on accepted ack");
        });
        try {
          await toolchainsSync.sendConfigureToolchains(runtimeId, current, {
            db,
            sleep,
            now: () => time,
          });
          expect(sleep.mock.calls.flat()).toEqual([
            1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
          ]);
          expect(
            transaction.mock.calls.filter(([, config]) => config?.accessMode === "read only"),
          ).toHaveLength(2);
          expect(sent).toHaveLength(7);
          expect(new Set(sent.map(({ commandId }) => commandId)).size).toBe(7);
          for (const { command } of sent) {
            expect(command).toEqual({
              type: "ConfigureToolchains",
              retentionComplete: true,
              toolchains: [{ tool: "jq", version: "1.7.1" }],
              repoRetentionDays: [],
            });
          }
          expect(warn).toHaveBeenCalledWith(
            expect.stringContaining("ConfigureToolchains returned ignored"),
          );
        } finally {
          transaction.mockRestore();
        }
      } finally {
        warn.mockRestore();
        await server.close();
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["superseded", "draining"] as const)(
      "stops retrying on a %s session",
      async (reason) => {
        const { db, pglite } = await createTestDatabase();
        const server = await startRuntimeWsTestServer();
        try {
          const { runtimeId, apiKey } = await createTestRuntime(db, {
            accountId: crypto.randomUUID(),
          });
          const ws = await connect(server.port, runtimeId, apiKey, [TOOLCHAINS_CAPABILITY]);
          const current = authority(runtimeId);
          const sent = collectCommands(ws, () => null);
          markRuntimeReady(runtimeId, current.connectionId, current.activeConnectionSeq);
          const sleep = vi.fn(async () => {
            if (reason === "superseded")
              await connect(server.port, runtimeId, apiKey, [TOOLCHAINS_CAPABILITY]);
            else markRuntimeDraining(runtimeId, current.connectionId);
          });
          await toolchainsSync.sendConfigureToolchains(runtimeId, current, { db, sleep });
          expect(sleep).toHaveBeenCalledExactlyOnceWith(1_000);
          expect(sent).toHaveLength(1);
          await toolchainsSync.sendConfigureToolchains(runtimeId, current, { db, sleep });
          expect(sleep).toHaveBeenCalledTimes(1);
          expect(sent).toHaveLength(1);
        } finally {
          await server.close();
          await destroyTestDatabase(pglite);
        }
      },
    );
  });

  it("gates stdio-bearing updates on the exact replacement socket before sending bytes", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let capable: WebSocket | undefined;
    let replacement: WebSocket | undefined;
    try {
      const accountId = crypto.randomUUID();
      await seedAccount(db, { id: accountId, slug: accountId });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      capable = await connect(port, runtimeId, apiKey, [
        MCP_STDIO_CAPABILITY,
        "repository-bound-reads-v1",
        "gitlab-ci-proof-v2",
      ]);
      replacement = await connect(port, runtimeId, apiKey, []);
      const received: ControlPlaneToRuntimeMessage["command"][] = [];
      replacement.on("message", (raw) => {
        const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (envelope.success) received.push(envelope.data.command);
      });
      await expect(
        sendRuntimeCommand(runtimeId, {
          type: "UpdateMcpServers",
          agentId: "42",
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
          mcpConfigRevision: 1,
          servers: {
            fetch: {
              transport: "stdio",
              integrationId: "fetch",
              command: "uvx",
              package: "mcp-server-fetch",
              args: [],
              env: {},
            },
          },
        }),
      ).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: [MCP_STDIO_CAPABILITY],
      });
      const { envelope } = await sealTestSecret(db, accountId, "sample");
      await expect(
        sendRuntimeCommand(runtimeId, {
          type: "ProviderOp",
          provider: "github",
          repoUrl: "https://github.com/o/r",
          token: envelope,
          authScheme: "github_token",
          deadlineMs: 10000,
          op: { type: "branch_rules", branch: "main", expectedRepositoryId: "7" },
        }),
      ).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: ["repository-bound-reads-v1"],
      });
      await expect(
        sendRuntimeCommand(runtimeId, {
          type: "ProviderOp",
          provider: "gitlab",
          repoUrl: "https://gitlab.example/o/r",
          token: envelope,
          authScheme: "gitlab_private_token",
          deadlineMs: 10000,
          op: {
            type: "readCommitChecks",
            expectedRepositoryId: "7",
            sha: "b".repeat(40),
            verifyEmptyCommit: true,
          },
          resultFeatures: ["missing_commit"],
        }),
      ).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: ["gitlab-ci-proof-v2"],
      });
      expect(received).toEqual([]);
    } finally {
      capable?.close();
      replacement?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("derives pinned push requirements from the command on the physical socket owner", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const received: ControlPlaneToRuntimeMessage["command"][] = [];
      const attachAck = (ws: WebSocket) => {
        ws.on("message", (raw) => {
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
          if (!parsed.success) return;
          received.push(parsed.data.command);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: parsed.data.commandId,
              accepted: true,
              result: { ok: true, value: null },
            }),
          );
        });
      };

      const common = {
        repoUrl: "https://github.com/o/r",
        verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId: "7" },
        gitToken: TEST_SEALED_ENVELOPE,
        authScheme: "github_token",
        pushId: "push:1",
        credentialExpiresAt: null,
      } as const;
      const scalar = {
        ...common,
        type: "GitPush",
        agentId: "42",
        branch: "feature",
        prePushHookTimeoutSecs: 60,
      } as const;
      const start = {
        ...scalar,
        pinned: {
          taskId: "t",
          worktreePath: "/worktrees/42",
          expectedExecutionGeneration: 1,
          expectedSpawnIncarnationId: crypto.randomUUID(),
        },
      } as const;
      const renewal = {
        ...common,
        type: "RenewGitPushCredential",
        renewalId: crypto.randomUUID(),
        pinned: true,
      } as const;
      const viaRelayOwner = (command: typeof start | typeof renewal) =>
        sendCommandWithAckLocal(
          runtimeId,
          { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: newWireCommandId(), command },
          5_000,
          [],
        );
      attachAck(await connect(port, runtimeId, apiKey, ["pinned_push_v1"]));
      await sendRuntimeCommand(runtimeId, start, 5000);
      attachAck(await connect(port, runtimeId, apiKey, []));
      for (const command of [start, renewal]) {
        const missing = {
          name: "CommandNotDispatchedError",
          missingCapabilities: ["pinned_push_v1"],
        };
        await expect(sendRuntimeCommand(runtimeId, command, 5000)).rejects.toMatchObject(missing);
        await expect(viaRelayOwner(command)).rejects.toMatchObject(missing);
      }
      await sendRuntimeCommand(runtimeId, scalar, 5000);
      attachAck(await connect(port, runtimeId, apiKey, ["pinned_push_v1"]));
      await viaRelayOwner(renewal);
      expect(received).toEqual([start, scalar, renewal]);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("requires the matching v36 capability for bound branches and editor trees at the relay socket", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let replicas: Awaited<ReturnType<typeof socketOwnerTestReplicas>> | undefined;
    try {
      const accountId = crypto.randomUUID();
      const old = await createTestRuntime(db, { accountId });
      const capable = await createTestRuntime(db, { accountId });
      const oldSocket = await connect(port, old.runtimeId, old.apiKey, [
        "repository-bound-reads-v1",
      ]);
      const oldAuthority = authorityForRuntime(old.runtimeId);
      if (!oldAuthority) throw new Error("Missing runtime authority");
      markRuntimeReady(old.runtimeId, oldAuthority.connectionId, oldAuthority.activeConnectionSeq);
      const repoUrl = "https://github.com/o/r";
      const { envelope } = await sealTestSecret(
        db,
        accountId,
        "branch-token",
        gitTransportTokenBinding(repoUrl),
      );
      const base = {
        type: "ProviderOp",
        provider: "github",
        repoUrl,
        token: envelope,
        authScheme: "github_token",
        deadlineMs: 2000,
      } as const;
      const ops = [
        { type: "checkBranch", branch: "topic" },
        { type: "pushBranch", branchName: "topic", baseShaOrRef: "main" },
        { type: "listRepoFiles", ref: "topic" },
      ] as const;
      function recordAndAck(socket: WebSocket) {
        const received: ControlPlaneToRuntimeMessage["command"][] = [];
        socket.on("message", (raw) => {
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
          if (!parsed.success) return;
          received.push(parsed.data.command);
          socket.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: parsed.data.commandId,
              accepted: true,
            }),
          );
        });
        return received;
      }
      const oldReceived = recordAndAck(oldSocket);
      const pair = await socketOwnerTestReplicas(db, old.runtimeId);
      replicas = pair;
      await vi.waitFor(() => {
        expect(pair.caller.remote(old.runtimeId)).toBeDefined();
      });
      for (const op of ops) {
        const bound = { ...op, expectedRepositoryId: "7" };
        const capability =
          op.type === "listRepoFiles"
            ? REPOSITORY_EDITOR_READS_CAPABILITY
            : REPOSITORY_BOUND_BRANCHES_CAPABILITY;
        const denial = {
          name: "CommandNotDispatchedError",
          missingCapabilities: [capability],
        };
        await expect(
          selectRuntimeForProviderOp(db, {
            accountId,
            requiredCapability: capability,
          }),
        ).rejects.toThrow("Connect a runtime to reach the repository");
        const command = { ...base, op: bound };
        await expect(sendRuntimeCommand(old.runtimeId, command)).rejects.toMatchObject(denial);
        // Even when the relaying caller omits its capability hint, the
        // socket owner derives the requirement from the operation.
        await expect(
          pair.caller.send({
            runtimeId: old.runtimeId,
            timeoutMs: 2000,
            requiredCapabilities: [],
            message: {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "command",
              commandId: newWireCommandId(),
              command,
            },
          }),
        ).rejects.toMatchObject(denial);
        await expect(sendRuntimeCommand(old.runtimeId, { ...base, op })).resolves.toMatchObject({
          accepted: true,
        });
      }
      await expect(
        sendRuntimeCommand(old.runtimeId, {
          ...base,
          op: { type: "branch_rules", branch: "main" },
          resultFeatures: ["branch_rule_credentials"],
        }),
      ).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: ["branch-rule-credentials-v1"],
      });
      // Branch-policy evidence needs its own capability, bound or not.
      const evidence = {
        type: "branch_rules",
        branch: "feat/x-y",
        expectedRepositoryId: "7",
        branchPolicyEvidence: "installation",
      } as const;
      expect(providerOperationCapability(evidence)).toBe(GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY);
      await expect(
        sendRuntimeCommand(old.runtimeId, { ...base, op: evidence }),
      ).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: [GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY],
      });
      expect(oldReceived.map((command) => command.type === "ProviderOp" && command.op)).toEqual(
        ops,
      );

      const start = {
        ...base,
        op: { type: "checkStartBranch", branch: "topic", expectedRepositoryId: "7" },
      } as const;
      const missingStartCapability = {
        name: "CommandNotDispatchedError",
        missingCapabilities: [PINNED_START_BRANCH_CHECK_CAPABILITY],
      };
      await expect(sendRuntimeCommand(old.runtimeId, start)).rejects.toMatchObject(
        missingStartCapability,
      );
      await expect(
        pair.caller.send({
          runtimeId: old.runtimeId,
          timeoutMs: 2000,
          requiredCapabilities: [],
          message: {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "command",
            commandId: newWireCommandId(),
            command: start,
          },
        }),
      ).rejects.toMatchObject(missingStartCapability);

      const socket = await connect(port, capable.runtimeId, capable.apiKey, [
        REPOSITORY_BOUND_BRANCHES_CAPABILITY,
        REPOSITORY_EDITOR_READS_CAPABILITY,
        GITHUB_BRANCH_POLICY_EVIDENCE_CAPABILITY,
        PINNED_START_BRANCH_CHECK_CAPABILITY,
      ]);
      const current = authorityForRuntime(capable.runtimeId);
      if (!current) throw new Error("Missing runtime authority");
      markRuntimeReady(capable.runtimeId, current.connectionId, current.activeConnectionSeq);
      await expect(
        selectRuntimeForProviderOp(db, {
          accountId,
          executionRuntimeId: old.runtimeId,
          requiredCapability: PINNED_START_BRANCH_CHECK_CAPABILITY,
        }),
      ).rejects.toThrow("Connect a runtime to reach the repository");
      await expect(
        selectRuntimeForProviderOp(db, {
          accountId,
          executionRuntimeId: capable.runtimeId,
          requiredCapability: PINNED_START_BRANCH_CHECK_CAPABILITY,
        }),
      ).resolves.toMatchObject({ id: capable.runtimeId });
      await expect(sendRuntimeCommand(capable.runtimeId, start, 2000, current)).rejects.toThrow(
        "Pinned Start requires its repository dispatch policy",
      );
      const capableReceived = recordAndAck(socket);
      const boundOps = ops.map((op) => ({ ...op, expectedRepositoryId: "7" }));
      for (const op of boundOps) {
        await expect(
          selectRuntimeForProviderOp(db, {
            accountId,
            requiredCapability: providerOperationCapability(op),
          }),
        ).resolves.toMatchObject({ id: capable.runtimeId });
        await expect(sendRuntimeCommand(capable.runtimeId, { ...base, op })).resolves.toMatchObject(
          {
            accepted: true,
          },
        );
      }
      await expect(
        sendRuntimeCommand(capable.runtimeId, { ...base, op: evidence }),
      ).resolves.toMatchObject({ accepted: true });
      expect(capableReceived.map((command) => command.type === "ProviderOp" && command.op)).toEqual(
        [...boundOps, evidence],
      );
    } finally {
      await replicas?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  it("derives the bound webhook requirement from the command on the physical socket owner", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const command = {
        type: "ProviderOp",
        provider: "github",
        repoUrl: "https://github.com/o/r",
        token: TEST_SEALED_ENVELOPE,
        authScheme: "github_token",
        deadlineMs: 10000,
        op: {
          type: "deleteWebhook",
          webhookId: "17",
          expectedRepositoryId: "7",
          url: "https://unc.example.test/api/webhooks/project/remote",
        },
      } as const;
      const received: ControlPlaneToRuntimeMessage["command"][] = [];
      const attachAck = (ws: WebSocket) => {
        ws.on("message", (raw) => {
          const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
          if (!parsed.success) return;
          received.push(parsed.data.command);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: parsed.data.commandId,
              accepted: true,
              result: { ok: true, value: null },
            }),
          );
        });
      };
      attachAck(await connect(port, runtimeId, apiKey, ["repository-bound-reads-v1"]));
      const beforeDispatch = vi.fn(() => Promise.resolve());
      // The relay can omit requiredCapabilities; operation semantics still gate the owner.
      await expect(
        sendCommandWithAckLocal(
          runtimeId,
          { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: newWireCommandId(), command },
          5_000,
          [],
          undefined,
          beforeDispatch,
        ),
      ).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
      });
      expect(beforeDispatch).not.toHaveBeenCalled();

      const legacy = { ...command, op: { type: "deleteWebhook", webhookId: "17" } } as const;
      await expect(sendRuntimeCommand(runtimeId, legacy, 5_000)).resolves.toMatchObject({
        accepted: true,
      });
      expect(received).toEqual([legacy]);

      attachAck(await connect(port, runtimeId, apiKey, [REPOSITORY_BOUND_HOOKS_CAPABILITY]));
      await expect(sendRuntimeCommand(runtimeId, command, 5_000)).resolves.toMatchObject({
        accepted: true,
      });
      expect(received).toEqual([legacy, command]);
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  async function pin(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    authority: NonNullable<ReturnType<typeof authorityForRuntime>>,
    s: Awaited<ReturnType<typeof scaffoldVerifiedGitTask>>,
  ) {
    const { runtimeId } = authority;
    const { taskId, coordinator } = s;
    const [task] = await db
      .update(tasks)
      .set({ runtimeId })
      .where(eq(tasks.id, taskId))
      .returning();
    const hint = {
      type: "RepoFetchDue" as const,
      agentId: String(coordinator.id),
      executionGeneration: 2,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await db
      .update(agents)
      .set({
        runtimeId,
        executionGeneration: 2,
        turnIncarnationId: hint.spawnIncarnationId,
        pid: 42,
        state: "idle",
      })
      .where(eq(agents.id, coordinator.id));
    return {
      task: must(task, "missing task"),
      hint,
      run: () => handleRepoFetchDue(db, authority, hint),
    };
  }

  it.each([
    "account deletion",
    "project deletion",
    "PAT rotation",
    "stop",
    "before hint",
    "rollback",
    "normal",
  ] as const)("fences pinned refresh at transport dispatch: %s", async (scope) => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    const prepare = remoteCredentials.prepareExecutionFetchCredential;
    const barrier = vi.spyOn(remoteCredentials, "prepareExecutionFetchCredential");
    try {
      const fixture = await scaffoldVerifiedGitTask(db, { withWorker: false });
      const { accountId, projectId, coordinator } = fixture;
      const { runtimeId, apiKey } = await createTestRuntime(db, { accountId });
      const socket = await connect(server.port, runtimeId, apiKey, ["pinned-lineage-v1"]);
      ws = socket;
      const authority = must(authorityForRuntime(runtimeId), "missing authority");
      markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
      const owner = await pin(db, authority, fixture);
      const sent: string[] = [];
      socket.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (!parsed.success) return;
        sent.push(parsed.data.command.type);
        socket.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.data.commandId,
            accepted: true,
          }),
        );
      });
      const deletions = () => startProjectHardDeletion(db, [projectId]);
      if (scope === "before hint") {
        await deletions();
        await expect(owner.run()).rejects.toThrow("Repository connection changed");
        expect(barrier).toHaveBeenCalledOnce();
      } else {
        barrier.mockImplementationOnce(async (...args) => {
          const credential = await prepare(...args);
          if (scope === "account deletion") await startAccountHardDeletion(db, accountId);
          if (scope === "project deletion") await deletions();
          if (scope === "PAT rotation")
            await seedProjectGitToken(db, { accountId, projectId, plaintext: "fixture-rotation" });
          if (scope === "stop")
            await db.update(agents).set({ pid: null }).where(eq(agents.id, coordinator.id));
          if (scope === "rollback")
            await expect(
              db.transaction(async (tx) => {
                await markProjectHardDeletionStarted(tx, [projectId]);
                throw new Error("rollback deletion");
              }),
            ).rejects.toThrow("rollback deletion");
          return credential;
        });
        if (scope === "normal" || scope === "rollback") await owner.run();
        else
          await expect(owner.run()).rejects.toThrow(
            scope === "account deletion"
              ? "Account is being deleted"
              : scope === "stop"
                ? "execution changed"
                : "Repository connection changed",
          );
        expect(barrier).toHaveBeenCalledOnce();
      }
      await socketCheckpoint(socket);
      expect(sent).toEqual(scope === "normal" || scope === "rollback" ? ["FetchRepo"] : []);
    } finally {
      barrier.mockRestore();
      vi.unstubAllEnvs();
      ws?.terminate();
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("isolates passive fetch owners and request heads while retaining physical ownership after timeout", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const first = await scaffoldVerifiedGitTask(db, { withWorker: false });
      const { accountId, userId } = first;
      const second = await scaffoldVerifiedGitTask(db, { accountId, userId, withWorker: false });
      const { runtimeId, apiKey } = await createTestRuntime(db, { accountId });
      const socket = await connect(server.port, runtimeId, apiKey, ["pinned-lineage-v1"]);
      ws = socket;
      const authority = must(authorityForRuntime(runtimeId), "missing authority");
      markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
      const pending: ControlPlaneToRuntimeMessage[] = [];
      socket.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success && parsed.data.command.type === "FetchRepo") pending.push(parsed.data);
      });
      const ack = (index: number, accepted = true) => {
        socket.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: must(pending[index], "missing command").commandId,
            accepted,
            ...(accepted ? {} : { error: "busy" }),
          }),
        );
      };
      await updateTaskPolicy(db, second.taskId, { kind: "manager" });
      await db
        .update(agents)
        .set({ wireName: "manager" })
        .where(eq(agents.id, second.coordinator.id));
      const a = await pin(db, authority, first);
      const b = await pin(db, authority, second);
      const target = await resolveRepoRuntimeTarget(db, a.task);
      const selected = await readTaskExecutionRepository(db, a.task);
      if (target.outcome !== "available" || selected.kind !== "pinned")
        throw new Error("Missing pinned target");
      const input = {
        agentId: String(first.coordinator.id),
        repository: FIXTURE_GIT_ROUTE,
        selected,
        credential: await remoteCredentials.prepareExecutionFetchCredential(db, selected),
        deferReconcile: true,
      };
      // Supersede the process after credential preparation, immediately before
      // the real socket admission. The replacement can retry without waiting.
      const prepare = remoteCredentials.prepareExecutionFetchCredential;
      const barrier = vi
        .spyOn(remoteCredentials, "prepareExecutionFetchCredential")
        .mockImplementationOnce(async (...args) => {
          const prepared = await prepare(...args);
          await db
            .update(agents)
            .set({ executionGeneration: 3 })
            .where(eq(agents.id, first.coordinator.id));
          return prepared;
        });
      try {
        await expect(a.run()).rejects.toThrow("Repository fetch execution changed before dispatch");
        expect(pending).toHaveLength(0);
      } finally {
        barrier.mockRestore();
      }
      a.hint.executionGeneration = 3;
      const checked = vi.fn(() => Promise.resolve());
      const policy = defineDispatchOwnerPolicy("test-fetch-join", z.object({}), checked);
      const options = { lockOwners: policy.bind({}) };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const timedOut = expect(a.run()).rejects.toThrow("Supervisor fetch timed out");
      await vi.waitFor(() => {
        expect(pending).toHaveLength(1);
      });
      await vi.advanceTimersByTimeAsync(REPO_FETCH_DUE_DEADLINE_MS);
      await timedOut;
      vi.useRealTimers();
      const other = expect(b.run()).rejects.toThrow("busy");
      await vi.waitFor(() => {
        expect(pending).toHaveLength(2);
      });
      expect(pending[1]?.command).toMatchObject({ agentId: String(second.coordinator.id) });
      ack(1, false);
      await other;
      const retry = b.run();
      await vi.waitFor(() => {
        expect(pending).toHaveLength(3);
      });
      ack(2);
      await retry;
      const requestHead = { number: 77, sha: "a".repeat(40) };
      const request = sendPinnedTaskFetchRepo(
        db,
        target.target,
        { ...input, requestHead },
        options,
      );
      await vi.waitFor(() => {
        expect(pending).toHaveLength(4);
      });
      expect(pending[3]?.command).toMatchObject({ requestHead });
      ack(3);
      await request;
      // The timed-out hint no longer owns a throttle slot. An equivalent
      // socket caller still joins its physical operation after reauthorization.
      const joined = sendRepoRuntimeCommand(
        db,
        target.target,
        fetchRepoCommand(
          input.agentId,
          input.repository,
          input.credential,
          undefined,
          Date.now() + REPO_FETCH_DUE_DEADLINE_MS,
        ),
        { ...options, pinnedRepository: selected, executionFetchCredential: input.credential },
      );
      await vi.waitFor(() => {
        expect(checked).toHaveBeenCalledTimes(2);
      });
      await db.select({ id: tasks.id }).from(tasks).limit(1);
      ack(0);
      await joined;
      expect(pending).toHaveLength(4);
      const fresh = a.run();
      await vi.waitFor(() => {
        expect(pending).toHaveLength(5);
      });
      ack(4);
      await fresh;
      await a.run();
      expect(pending).toHaveLength(5);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      ws?.terminate();
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("retains the socket-owned bounded fetch beyond ACK budgets and releases on terminal ACK", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const accountId = crypto.randomUUID();
      await seedAccount(db, { id: accountId, slug: accountId });
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      ws = await connect(port, runtimeId, apiKey, []);
      const pending: string[] = [];
      ws.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success && parsed.data.command.type === "FetchRepo")
          pending.push(parsed.data.commandId);
      });
      const command = {
        type: "FetchRepo" as const,
        agentId: "42",
        repoUrl: "https://example.com/repo",
        verifiedOwner: {
          provider: "github" as const,
          forgeOrigin: "https://example.com",
          repositoryId: "42",
        },
        gitToken: null,
        authScheme: null,
        branch: "main",
        deadlineMs: Date.now() + 15_000,
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const firstId = newWireCommandId(),
        joinedId = newWireCommandId();
      const first = sendRuntimeCommand(runtimeId, command, 1_000, undefined, firstId);
      void first.catch(() => undefined);
      await vi.waitFor(() => {
        expect(pending).toHaveLength(1);
      });
      await vi.advanceTimersByTimeAsync(65_000);
      let settled = false;
      void first
        .finally(() => {
          settled = true;
        })
        .catch(() => undefined);
      // A distinct caller bypasses diff's in-process throttle and joins at the socket owner.
      const joined = sendRuntimeCommand(
        runtimeId,
        { ...command, agentId: "43" },
        1_000,
        undefined,
        joinedId,
      );
      void joined.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(500);
      expect(settled).toBe(false);
      expect(pending).toHaveLength(1);
      const ack = (index: number) => {
        const commandId = pending[index];
        if (commandId === undefined) throw new Error("FetchRepo was not dispatched");
        ws?.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId,
            accepted: true,
          }),
        );
      };
      ack(0);
      const [physicalAck, joinedAck] = await Promise.all([first, joined]);
      expect(physicalAck.commandId).toBe(firstId);
      expect(joinedAck.commandId).toBe(joinedId);
      const next = sendRuntimeCommand(runtimeId, command, 1_000);
      void next.catch(() => undefined);
      await vi.waitFor(() => {
        expect(pending).toHaveLength(2);
      });
      ack(1);
      await next;
      // A post-send fence failure is uncertain, not cancellation of the runtime work.
      await expect(
        sendRuntimeCommand(
          runtimeId,
          command,
          1_000,
          undefined,
          undefined,
          undefined,
          (dispatch) => {
            dispatch();
            return Promise.reject(new Error("dispatch transaction failed"));
          },
        ),
      ).rejects.toThrow("Runtime command sent before its dispatch transaction failed");
      await vi.waitFor(() => {
        expect(pending).toHaveLength(3);
      });
      const afterFenceFailure = sendRuntimeCommand(runtimeId, command, 1_000);
      void afterFenceFailure.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(500);
      expect(pending).toHaveLength(3);
      ack(2);
      await afterFenceFailure;
      const afterCompletion = sendRuntimeCommand(runtimeId, command, 1_000);
      void afterCompletion.catch(() => undefined);
      await vi.waitFor(() => {
        expect(pending).toHaveLength(4);
      });
      ack(3);
      await afterCompletion;
    } finally {
      vi.useRealTimers();
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  });

  const CLEAN = cleanWorktreeCommand({
    worktreePath: "/repos/worktrees/repo/7",
    command: "cargo clean",
    expectedOwner: { agentId: "7", executionGeneration: 2 },
    timeoutSecs: WORKSPACE_CLEAN_TIMEOUT_SECS,
  });

  describe("worktree cleanup", () => {
    it("dispatches CleanWorktree", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const ws = await connect(port, runtimeId, apiKey, []);
        const received: ControlPlaneToRuntimeMessage["command"][] = [];
        ws.on("message", (raw) => {
          const envelope = controlPlaneToRuntimeMessageSchema.safeParse(
            JSON.parse(wsRawToUtf8(raw)),
          );
          if (!envelope.success) return;
          received.push(envelope.data.command);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: envelope.data.commandId,
              accepted: true,
            }),
          );
        });

        await sendRuntimeCommand(runtimeId, CLEAN, 5_000);

        expect(received.map((c) => c.type)).toEqual(["CleanWorktree"]);
        expect(received[0]).toMatchObject({
          worktreePath: "/repos/worktrees/repo/7",
          command: "cargo clean",
          expectedAgentId: "7",
          expectedExecutionGeneration: 2,
        });
        ws.close();
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("branch prune", () => {
    const PRUNE = pruneBranchesCommand([
      { repoUrl: "https://github.com/o/r", keepBranches: ["unc/live-1/coordinator"] },
    ]);

    it("dispatches PruneBranches only to a socket advertising prune_branches_v1", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      let capable: WebSocket | undefined;
      let replacement: WebSocket | undefined;
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const answer = (ws: WebSocket, received: ControlPlaneToRuntimeMessage["command"][]) => {
          ws.on("message", (raw) => {
            const envelope = controlPlaneToRuntimeMessageSchema.safeParse(
              JSON.parse(wsRawToUtf8(raw)),
            );
            if (!envelope.success) return;
            received.push(envelope.data.command);
            ws.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId: envelope.data.commandId,
                accepted: true,
                result: { deleted: 3, failed: 1, reposSkipped: 0 },
              }),
            );
          });
        };
        capable = await connect(port, runtimeId, apiKey, [PRUNE_BRANCHES_CAPABILITY]);
        const capableReceived: ControlPlaneToRuntimeMessage["command"][] = [];
        answer(capable, capableReceived);

        const ack = await sendRuntimeCommand(runtimeId, PRUNE, 5_000);
        expect(pruneBranchesResultSchema.parse(ack.result)).toEqual({
          deleted: 3,
          failed: 1,
          reposSkipped: 0,
        });
        expect(capableReceived).toEqual([PRUNE]);

        // The gate reads the selected socket: a replacement without the
        // capability receives nothing, whatever the caller passes.
        replacement = await connect(port, runtimeId, apiKey, []);
        const replacementReceived: ControlPlaneToRuntimeMessage["command"][] = [];
        answer(replacement, replacementReceived);
        for (const additional of [undefined, PRUNE_BRANCHES_CAPABILITY]) {
          await expect(
            sendRuntimeCommand(
              runtimeId,
              PRUNE,
              5_000,
              undefined,
              undefined,
              undefined,
              undefined,
              additional,
            ),
          ).rejects.toMatchObject({
            name: "CommandNotDispatchedError",
            missingCapabilities: [PRUNE_BRANCHES_CAPABILITY],
          });
        }
        expect(replacementReceived).toEqual([]);
        expect(capableReceived).toHaveLength(1);
      } finally {
        capable?.close();
        replacement?.close();
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps the wire literal and rejects an oversized or ambiguous keep set", () => {
      expect(PRUNE_BRANCHES_CAPABILITY).toBe("prune_branches_v1");
      const envelope = (command: ControlPlaneToRuntimeMessage["command"]) =>
        controlPlaneToRuntimeMessageSchema.safeParse({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "command",
          commandId: newWireCommandId(),
          command,
        }).success;
      expect(envelope(PRUNE)).toBe(true);
      const half = Array.from({ length: 25_000 }, (_, i) => `b/${String(i)}`);
      expect(
        envelope(
          pruneBranchesCommand([
            { repoUrl: "https://github.com/o/a", keepBranches: half },
            { repoUrl: "https://github.com/o/b", keepBranches: half },
          ]),
        ),
      ).toBe(true);
      expect(
        envelope(
          pruneBranchesCommand([
            { repoUrl: "https://github.com/o/a", keepBranches: half },
            { repoUrl: "https://github.com/o/b", keepBranches: [...half, "one-more"] },
          ]),
        ),
      ).toBe(false);
      expect(
        envelope(
          pruneBranchesCommand([
            { repoUrl: "https://github.com/o/a", keepBranches: ["x"] },
            { repoUrl: "https://github.com/o/a", keepBranches: ["y"] },
          ]),
        ),
      ).toBe(false);
      expect(pruneBranchesResultSchema.safeParse({ deleted: 1, failed: 0 }).success).toBe(false);
      expect(
        pruneBranchesResultSchema.safeParse({ deleted: 1, failed: 0, reposSkipped: 0, extra: 1 })
          .success,
      ).toBe(false);
    });
  });

  it("keeps a pinned merge refusal in the sending module graph when another graph registers last", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startRuntimeWsTestServer();
    const foreignKind = "test-foreign-only-v1";
    const registries = globalThis as {
      __runtimeDispatchPolicies?: Map<string, object>;
      __runtimeDispatchValidators?: Map<string, object>;
    };
    const shared = [
      must(registries.__runtimeDispatchPolicies, "missing policies"),
      must(registries.__runtimeDispatchValidators, "missing validators"),
    ].map((map) => ({ map, entry: map.get(PINNED_PR_POLICY) }));
    let socket: WebSocket | undefined;
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      socket = await connect(server.port, runtimeId, apiKey, [
        PINNED_PUBLICATION_CAPABILITY,
        "pinned-merge-v1",
      ]);
      const received: string[] = [];
      socket.on("message", (raw) => {
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
        if (parsed.success) received.push(parsed.data.command.type);
      });
      const authority = must(authorityForRuntime(runtimeId), "missing authority");
      const command = {
        type: "ProviderOp",
        pinnedPublication: true,
        provider: "gitlab",
        repoUrl: "https://gitlab.example/o/r",
        token: TEST_SEALED_ENVELOPE,
        authScheme: "gitlab_oauth",
        deadlineMs: 10_000,
        op: {
          type: "mergePullRequest",
          expectedRepositoryId: "7",
          number: 5,
          expectedHeadSha: "a".repeat(40),
          expectedBaseBranch: "main",
        },
      } as const;
      const refusal = new UnsentDispatchContentionError("pinned publication dispatch", "55P03");
      const execute = vi.fn(() => Promise.reject(refusal));
      const policy = defineDispatchPolicy(
        PINNED_PR_POLICY,
        z.strictObject({ digest: z.string() }),
        execute,
      );

      vi.resetModules();
      const foreign = await import("@/server/runtime/dispatch-policy-registry");
      expect(foreign.defineDispatchPolicy).not.toBe(defineDispatchPolicy);
      const foreignValidate = vi.fn(() => false);
      const foreignExecute = vi.fn(() => Promise.resolve());
      foreign.defineDispatchPolicy(PINNED_PR_POLICY, z.custom(foreignValidate), foreignExecute);

      // The registry must carry the refusal: the fence closure fails differently.
      const closure = vi.fn(() => Promise.reject(new Error("fence closure invoked")));
      const fence = Object.assign(closure, {
        policy: policy.descriptor({ digest: hashTaskStatePayload(command) }),
      });
      await expect(
        sendCommandWithAckLocal(
          runtimeId,
          { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: newWireCommandId(), command },
          5_000,
          [],
          authority,
          undefined,
          fence,
        ),
      ).rejects.toBe(refusal);
      expect(closure).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledOnce();
      expect(foreignValidate).not.toHaveBeenCalled();
      expect(foreignExecute).not.toHaveBeenCalled();
      await socketCheckpoint(socket);
      expect(received).toEqual([]);

      const onlyForeign = vi.fn(() => Promise.resolve("foreign"));
      foreign.defineDispatchPolicy(foreignKind, z.literal("valid"), onlyForeign);
      expect(() => {
        validateDispatchPolicy({ kind: foreignKind, args: "invalid" });
      }).toThrow("Invalid runtime dispatch policy witness");
      const fallback = { kind: foreignKind, args: "valid" };
      validateDispatchPolicy(fallback);
      await expect(executeDispatchPolicy({ db, authority }, fallback)).resolves.toBe("foreign");
      expect(onlyForeign).toHaveBeenCalledOnce();
    } finally {
      for (const { map, entry } of shared) {
        map.delete(foreignKind);
        if (entry) map.set(PINNED_PR_POLICY, entry);
        else map.delete(PINNED_PR_POLICY);
      }
      socket?.close();
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("guardrail-denial-labels-capability", () => {
  beforeEach(() => {
    resetRuntimeConnectionsForTests();
  });

  function wsRawToUtf8(raw: WsRawData): string {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    return Buffer.concat(raw).toString("utf8");
  }

  interface TestSocket {
    ws: WebSocket;
    received: ControlPlaneToRuntimeMessage["command"][];
    rawFrames: string[];
  }

  async function connect(
    port: number,
    runtimeId: string,
    apiKey: string,
    capabilities: string[],
  ): Promise<TestSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    const socket: TestSocket = { ws, received: [], rawFrames: [] };
    ws.on("message", (raw) => {
      const text = wsRawToUtf8(raw);
      const envelope = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
      if (!envelope.success) return;
      socket.rawFrames.push(text);
      socket.received.push(envelope.data.command);
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: envelope.data.commandId,
          accepted: true,
        }),
      );
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          connectionId: crypto.randomUUID(),
          runtimeId,
          apiKey,
          version: "test",
          availableAdapters: [],
          capabilities,
        }),
      ),
    );
    await ws.waitForAdmission();
    return socket;
  }

  function spawn(commandLabels?: { name: string; reason: string }[]) {
    return spawnAgentCommand({
      agentId: "42",
      taskId: "1",
      adapterType: "claude",
      config: {
        model: "test-model",
        extraArgs: [],
        env: {},
        sealedEnv: {},
        inactivityIdleSecs: 30,
        autoCompactTokens: 300_000,
        guardrailPolicy: { commandPrefixes: [["sleep"]], commandLabels },
      },
      mcpConfig: { mcpConfigRevision: 1, servers: {} },
      projectSlug: "project",
      files: [],
    });
  }

  const LABELLED = spawn([{ name: "no sleep", reason: "Poll readiness instead." }]);
  const UNLABELLED = spawn();

  async function withRuntime(
    run: (ctx: { port: number; runtimeId: string; apiKey: string }) => Promise<void>,
  ): Promise<void> {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      await run({ port, runtimeId, apiKey });
    } finally {
      await close();
      await destroyTestDatabase(pglite);
    }
  }

  describe("guardrail labels", () => {
    it("delivers labels to the selected socket", async () => {
      await withRuntime(async ({ port, runtimeId, apiKey }) => {
        const socket = await connect(port, runtimeId, apiKey, []);
        await sendRuntimeCommand(runtimeId, LABELLED, 5_000);
        expect(socket.received).toHaveLength(1);
        expect(socket.received[0]).toMatchObject({
          type: "SpawnAgent",
          config: {
            guardrailPolicy: {
              commandPrefixes: [["sleep"]],
              commandLabels: [{ name: "no sleep", reason: "Poll readiness instead." }],
            },
          },
        });
        socket.ws.close();
      });
    });

    it("omits empty labels", async () => {
      await withRuntime(async ({ port, runtimeId, apiKey }) => {
        const socket = await connect(port, runtimeId, apiKey, []);
        await sendRuntimeCommand(runtimeId, UNLABELLED, 5_000);
        expect(socket.received).toHaveLength(1);
        expect(socket.rawFrames[0]).not.toContain("commandLabels");
        socket.ws.close();
      });
    });
  });

  it("refuses a continue-bearing spawn on an incapable replacement socket, which receives only the plain spawn", async () => {
    await withRuntime(async ({ port, runtimeId, apiKey }) => {
      const capable = await connect(port, runtimeId, apiKey, [SPAWN_CONTINUE_INPUT_CAPABILITY]);
      const replacement = await connect(port, runtimeId, apiKey, []);
      const continued = {
        ...UNLABELLED,
        continueInput: { text: "continue", triggeringEventId: "continue-event" },
      };
      await expect(sendRuntimeCommand(runtimeId, continued, 5_000)).rejects.toMatchObject({
        name: "CommandNotDispatchedError",
        missingCapabilities: [SPAWN_CONTINUE_INPUT_CAPABILITY],
      });
      expect(replacement.received).toEqual([]);
      await sendRuntimeCommand(runtimeId, UNLABELLED, 5_000);
      expect(replacement.received).toHaveLength(1);
      expect(replacement.rawFrames[0]).not.toContain("continueInput");
      expect(capable.received).toEqual([]);
      capable.ws.close();
      replacement.ws.close();
    });
  });
});

describe("opencode-auth-capability", () => {
  /**
   * `OpencodeAuth` is gated on the `opencode-auth-v1` handshake capability.
   *
   * Two reasons, and both matter. The runtime's `WireCommand` is
   * `#[serde(tag = "type")]` with no `#[serde(other)]`, so an unknown variant
   * fails the whole `ControlPlaneMessage` deserialize and the runtime acks
   * NOTHING — a blind send would block for the full command timeout. And the
   * runtime advertises this only when the opencode binary is installed, a repos
   * dir exists for the auth helper's private store, and the target is Linux, so
   * its absence also means "this host cannot serve the flow".
   */

  beforeEach(() => {
    resetRuntimeConnectionsForTests();
  });

  function wsRawToUtf8(raw: WsRawData): string {
    if (typeof raw === "string") return raw;
    if (Buffer.isBuffer(raw)) return raw.toString("utf8");
    if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
    return Buffer.concat(raw).toString("utf8");
  }

  async function connect(
    port: number,
    runtimeId: string,
    apiKey: string,
    capabilities: string[],
  ): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        resolve();
      });
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          connectionId: crypto.randomUUID(),
          runtimeId,
          apiKey,
          version: "test",
          availableAdapters: [],
          capabilities,
        }),
      ),
    );
    await ws.waitForAdmission();
    return ws;
  }

  const LIST = opencodeAuthCommand({ op: "List" }, {});

  describe("opencode-auth-v1 capability gate", () => {
    it("refuses OpencodeAuth on a runtime that does not advertise it, sending nothing", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const ws = await connect(port, runtimeId, apiKey, []);
        const received: ControlPlaneToRuntimeMessage["command"][] = [];
        ws.on("message", (raw) => {
          const envelope = controlPlaneToRuntimeMessageSchema.safeParse(
            JSON.parse(wsRawToUtf8(raw)),
          );
          if (envelope.success) received.push(envelope.data.command);
        });

        // A generous timeout on purpose: the point is that it rejects at once
        // rather than eventually timing out.
        await expect(sendRuntimeCommand(runtimeId, LIST, 30_000)).rejects.toThrow(
          /does not support required capability/i,
        );
        expect(received).toHaveLength(0);
        ws.close();
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    });

    it("dispatches to a runtime that advertises it and parses the provider list", async () => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startRuntimeWsTestServer();
      try {
        const { runtimeId, apiKey } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const ws = await connect(port, runtimeId, apiKey, [OPENCODE_AUTH_CAPABILITY]);
        const received: ControlPlaneToRuntimeMessage["command"][] = [];
        ws.on("message", (raw) => {
          const envelope = controlPlaneToRuntimeMessageSchema.safeParse(
            JSON.parse(wsRawToUtf8(raw)),
          );
          if (!envelope.success) return;
          received.push(envelope.data.command);
          ws.send(
            JSON.stringify({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: envelope.data.commandId,
              accepted: true,
              result: {
                status: "ok",
                providers: [
                  {
                    id: "zai-coding-plan",
                    name: "Z.AI Coding Plan",
                    connected: true,
                    credentialType: "api",
                    source: "file",
                    envVars: [],
                    methods: [],
                  },
                  {
                    id: "openrouter",
                    name: "OpenRouter",
                    connected: true,
                    credentialType: null,
                    // Connected through an inherited process variable, with no
                    // auth.json entry at all. Removing an entry it never had
                    // would change nothing, so the view offers no logout.
                    source: "env",
                    envVars: ["OPENROUTER_API_KEY"],
                    methods: [],
                  },
                ],
                authContent: null,
                login: null,
              },
            }),
          );
        });

        const ack = await sendRuntimeCommand(runtimeId, LIST, 5_000);
        expect(received.map((c) => c.type)).toEqual(["OpencodeAuth"]);
        const parsed = opencodeAuthListResultSchema.safeParse(ack.result);
        expect(parsed.success).toBe(true);
        if (!parsed.success) return;
        expect(parsed.data.providers.map((p) => p.source)).toEqual(["file", "env"]);
        expect(parsed.data.providers[1]?.envVars).toEqual(["OPENROUTER_API_KEY"]);
        ws.close();
      } finally {
        await close();
        await destroyTestDatabase(pglite);
      }
    });
  });
});

it("gates toolchains on the same capability literal as the runtime", () => {
  const rust = readFileSync(
    new URL("../../../runtime/src/ws_client/mod.rs", import.meta.url),
    "utf8",
  );
  expect(/const TOOLCHAINS_CAPABILITY:\s*&str\s*=\s*"([^"]+)";/.exec(rust)?.[1]).toBe(
    TOOLCHAINS_CAPABILITY,
  );
  expect(TOOLCHAINS_CAPABILITY).toBe("toolchains-v1");
  expect(HOST_RUNTIME_CAPABILITIES).toContain(TOOLCHAINS_CAPABILITY);
});
