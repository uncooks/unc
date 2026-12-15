import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import WebSocket from "../helpers/runtime-test-websocket";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_RUNTIME_INSTANCE_ID,
} from "../helpers/runtime-signal";
import { waitFor } from "../helpers/assert";
import { ulid } from "ulid";
import {
  RuntimeIoInTransactionError,
  assertRuntimeIoOutsideTransaction,
} from "@/server/db/transaction-scope";
import { interruptAgentCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  sendCommandWithAck,
  authorityForRuntime,
  isRuntimeConnected,
} from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";

function latch() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

const command = interruptAgentCommand("7", 0);
const senders = {
  runtimeCommand: () => sendRuntimeCommand("guard-runtime", command, 100),
  commandWithAck: () =>
    sendCommandWithAck(
      "guard-runtime",
      {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "command",
        commandId: ulid(),
        command,
      },
      100,
    ),
};

beforeEach(() => {
  registerStubRuntimeSocket("guard-runtime");
});
afterEach(() => {
  resetRuntimeConnectionsForTests();
});

for (const [name, send] of Object.entries(senders)) {
  describe(`${name} transaction scope`, () => {
    it("rejects a captured root sender inside a transaction and a nested savepoint before dispatch", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const capturedRootSend = send;
        await db.transaction(async (tx) => {
          await expect(capturedRootSend()).rejects.toBeInstanceOf(RuntimeIoInTransactionError);
          await tx.transaction(async () => {
            await expect(capturedRootSend()).rejects.toBeInstanceOf(RuntimeIoInTransactionError);
          });
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps the open outer scope in detached work from a settled savepoint", async () => {
      const { db, pglite } = await createTestDatabase();
      const gate = latch();
      let detached!: Promise<void>;
      try {
        await db.transaction(async (tx) => {
          await tx.transaction(() => {
            detached = gate.ready.then(async () => {
              await expect(send()).rejects.toBeInstanceOf(RuntimeIoInTransactionError);
            });
            return Promise.resolve();
          });
          gate.release();
          await detached;
        });
      } finally {
        gate.release();
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["commit", "rollback", "failed commit"] as const)(
      "clears detached scope after %s",
      async (settlement) => {
        const { db, pglite } = await createTestDatabase();
        const gate = latch();
        let detached!: Promise<void>;
        try {
          if (settlement === "failed commit") {
            await db.execute(sql`CREATE TABLE guard_parent (id integer PRIMARY KEY)`);
            await db.execute(
              sql`CREATE TABLE guard_child (parent_id integer REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)`,
            );
          }
          const transaction = db.transaction(async (tx) => {
            detached = gate.ready.then(async () => {
              // Reaching the socket proves a stale ALS scope does not reject this continuation.
              await expect(send()).rejects.toThrow("cannot dispatch commands");
            });
            if (settlement === "rollback") throw new Error("rollback requested");
            if (settlement === "failed commit")
              await tx.execute(sql`INSERT INTO guard_child VALUES (1)`);
          });
          if (settlement === "commit") await transaction;
          else await expect(transaction).rejects.toThrow();
          gate.release();
          await detached;
        } finally {
          gate.release();
          if (settlement === "failed commit") {
            await db.execute(sql`DROP TABLE IF EXISTS guard_child`);
            await db.execute(sql`DROP TABLE IF EXISTS guard_parent`);
          }
          await destroyTestDatabase(pglite);
        }
      },
    );
  });
}

describe("runtime command dispatch fence", () => {
  it("allows its own short fence after the entry guard and reaches the socket", async () => {
    const { db, pglite } = await createTestDatabase();
    const beforeDispatch = vi.fn(() => {
      return Promise.resolve();
    });
    const dispatchFence = vi.fn(async (dispatch: () => void) => {
      await db.transaction(() => {
        expect(() => {
          assertRuntimeIoOutsideTransaction("probe");
        }).toThrow(RuntimeIoInTransactionError);
        dispatch();
        return Promise.resolve();
      });
    });
    try {
      await expect(
        sendRuntimeCommand(
          "guard-runtime",
          command,
          100,
          undefined,
          undefined,
          beforeDispatch,
          dispatchFence,
        ),
      ).rejects.toThrow("cannot dispatch commands");
      expect(beforeDispatch).toHaveBeenCalledOnce();
      expect(dispatchFence).toHaveBeenCalledOnce();
      await db.transaction(async () => {
        await expect(
          sendRuntimeCommand(
            "guard-runtime",
            command,
            100,
            undefined,
            undefined,
            beforeDispatch,
            dispatchFence,
          ),
        ).rejects.toBeInstanceOf(RuntimeIoInTransactionError);
      });
      expect(beforeDispatch).toHaveBeenCalledOnce();
      expect(dispatchFence).toHaveBeenCalledOnce();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a refused dispatch handled while its fence rolls back", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    // A real ROLLBACK is a database round trip: the event loop turns between
    // the refused send and the fence's rejection.
    const turn = () => new Promise((resolve) => setTimeout(resolve, 20));
    try {
      await expect(
        sendRuntimeCommand(
          "guard-runtime",
          command,
          100,
          undefined,
          undefined,
          undefined,
          async (dispatch) => {
            try {
              dispatch();
            } catch (error) {
              await turn();
              throw error;
            }
          },
        ),
      ).rejects.toThrow("cannot dispatch commands");
      await turn();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

it("renews a linked-user push after commit through production send and transaction fences", async () => {
  const { db, pglite } = await createTestDatabase();
  const server = await startRuntimeWsTestServer();
  let ws: WebSocket | undefined;
  try {
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { agents, tasks, projects, credentialAccounts, gitPushRequests } =
      await import("@/server/db/schema");
    const { encryptAppSecret } = await import("@/server/app-secrets");
    const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
    const { resolveGitCredential } = await import("@/server/git/credentials");
    const { gitPushCommand } = await import("@/server/runtime/commands");
    const { insertGitPushRequest, prepareGitPushCredentialRenewal, sendGitPushCredentialRenewal } =
      await import("@/server/engine/git-push-requests");
    const f = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, f.projectId));
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: f.accountId,
    });
    ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/runtime`);
    await new Promise<void>((resolve, reject) => {
      ws?.once("open", resolve);
      ws?.once("error", reject);
    });
    const runtime = ws;
    const commands: import("@/server/runtime/protocol").RuntimeCommandBody[] = [];
    runtime.on("message", (raw) => {
      const envelope = JSON.parse(
        Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString("utf8")
            : raw.toString("utf8"),
      ) as {
        kind: string;
        commandId: string;
        command: import("@/server/runtime/protocol").RuntimeCommandBody;
      };
      if (envelope.kind === "command") {
        commands.push(envelope.command);
        runtime.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: envelope.commandId,
            accepted: true,
            ...(envelope.command.type === "ProviderOp"
              ? { result: { ok: true, value: { allowed: true } } }
              : {}),
          }),
        );
      }
    });
    const connectionId = crypto.randomUUID();
    runtime.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          instanceId: TEST_RUNTIME_INSTANCE_ID,
          runtimeId,
          connectionId,
          apiKey,
          version: "guard-test",
          capabilities: ["sealedSecretsV1"],
          availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
        }),
      ),
    );
    await waitFor(() => isRuntimeConnected(runtimeId), {
      timeout: 5_000,
      message: "runtime did not connect",
    });
    await runtime.waitForAdmission();
    runtime.send(JSON.stringify(signalEnvelope(activeAgentsSignal([], connectionId))));
    await runtime.waitForReady();
    const authority = authorityForRuntime(runtimeId);
    if (!authority) throw new Error("runtime authority missing");
    await db.transaction(async () => {
      await expect(sendRuntimeCommand(runtimeId, command, 1_000, authority)).rejects.toBeInstanceOf(
        RuntimeIoInTransactionError,
      );
    });
    await expect(sendRuntimeCommand(runtimeId, command, 1_000, authority)).resolves.toMatchObject({
      accepted: true,
    });
    await db.update(agents).set({ runtimeId }).where(eq(agents.id, f.coordinator.id));
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
    const minter = getForgeTokenMinter();
    vi.spyOn(minter, "resolveOAuthClient").mockImplementation((provider) =>
      Promise.resolve({ provider, clientId: "guard-client" }),
    );
    const refresh = vi.spyOn(minter, "refreshOAuthToken").mockResolvedValue({
      clientId: "guard-client",
      accessToken: "guard-renewed-user-token",
      refreshToken: "guard-rotated-refresh",
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
      refreshTokenExpiresAt: null,
      scope: null,
    });
    await db.insert(credentialAccounts).values({
      id: "guard-link",
      userId: f.userId,
      providerId: "github",
      accountId: "42",
      forgeLogin: "actor",
      oauthClientId: "guard-client",
      accessToken: encryptAppSecret(
        credentialAccountTokenRef("access_token_ciphertext", {
          userId: f.userId,
          providerId: "github",
          accountId: "42",
        }),
        "guard-user-token",
      ),
      refreshToken: encryptAppSecret(
        credentialAccountTokenRef("refresh_token_ciphertext", {
          userId: f.userId,
          providerId: "github",
          accountId: "42",
        }),
        "guard-refresh",
      ),
      accessTokenExpiresAt: new Date(Date.now() + 3600_000),
    });
    const { createGitProviderForProject } = await import("@/server/git/provider");
    const provider = await createGitProviderForProject(db, { projectId: f.projectId, actor: null });
    expect(await provider.checkUserPushAccess({ userId: "42", login: "actor" })).toEqual({
      allowed: true,
    });
    const user = await resolveGitCredential(db, {
      projectId: f.projectId,
      op: "push",
      actor: { userId: f.userId },
    });
    expect(user.principal).toBe("user:guard-link");
    const { projectRepoSelection } = await import("@/server/engine/repo");
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, f.projectId));
    if (!project?.repoUrl) throw new Error("Missing repository");
    const pushId = ulid();
    await db.transaction((tx) =>
      insertGitPushRequest(tx, {
        pushId,
        origin: "auto",
        taskId: f.taskId,
        project,
        coordinator: { id: f.coordinator.id, branchName: "b1" },
        runtimeId,
        ownerEffectId: null,
      }),
    );
    await db
      .update(gitPushRequests)
      .set({
        state: "running",
        sendAttempts: 1,
        credentialPrincipal: user.principal,
        credentialUserFence: user.userFence,
        command: gitPushCommand(String(f.coordinator.id), project.repoUrl, user, "b1", {
          pushId,
          prePushHookTimeoutSecs: 600,
          verifiedOwner: {
            provider: "github",
            forgeOrigin: new URL(project.repoUrl).origin,
            repositoryId: "7",
          },
        }),
      })
      .where(eq(gitPushRequests.id, pushId));
    await db
      .update(credentialAccounts)
      .set({ accessTokenExpiresAt: new Date(0) })
      .where(eq(credentialAccounts.id, "guard-link"));
    const input = { runtimeId, pushId, renewalId: crypto.randomUUID() };
    await db.transaction(async (tx) => {
      expect(await prepareGitPushCredentialRenewal(tx, input)).toBe(true);
      await expect(sendRuntimeCommand(runtimeId, command, 1_000, authority)).rejects.toBeInstanceOf(
        RuntimeIoInTransactionError,
      );
    });
    await sendGitPushCredentialRenewal(db, input);
    await sendGitPushCredentialRenewal(db, input);
    expect(refresh).toHaveBeenCalledTimes(1);
    const renewals = commands.filter((c) => c.type === "RenewGitPushCredential");
    expect(renewals).toHaveLength(2);
    expect(renewals[0]).toEqual(renewals[1]);
    expect(JSON.stringify(renewals)).not.toContain("guard-renewed-user-token");
    expect(
      (await db.select().from(gitPushRequests).where(eq(gitPushRequests.id, pushId)))[0]
        ?.credentialPrincipal,
    ).toBe("user:guard-link");
  } finally {
    vi.restoreAllMocks();
    ws?.terminate();
    await server.close();
    await destroyTestDatabase(pglite);
  }
});
