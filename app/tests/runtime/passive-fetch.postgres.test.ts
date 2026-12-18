import { once } from "node:events";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTestDb, type AppDb } from "@/server/db/client";
import { agents, tasks } from "@/server/db/schema";
import {
  markAccountHardDeletionStarted,
  startAccountHardDeletion,
} from "@/server/engine/hard-delete";
import { handleRepoFetchDue } from "@/server/engine/repo-fetch-due";
import * as credentials from "@/server/git/credentials";
import * as connection from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { must } from "../helpers/assert";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { socketOwnerTestReplicas } from "../helpers/replica";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { signalEnvelope, TEST_RUNTIME_INSTANCE_ID } from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { socketCheckpoint, startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { FIXTURE_GIT_ROUTE, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";

describePostgres("legacy passive account admission", () => {
  let env: PostgresTestEnv;
  let server: Awaited<ReturnType<typeof startRuntimeWsTestServer>>;
  const clients: WebSocket[] = [];
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "passive_fetch", schema: { kind: "app" } });
    setTestDb((await env.session("handshake")).db);
    server = await startRuntimeWsTestServer();
  }, 120_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const client of clients.splice(0)) client.terminate();
    await server.close();
    setTestDb(null);
    await env.destroy();
  });
  async function checkout(db: AppDb, beforeAck?: (type: string) => Promise<void>) {
    const { accountId, taskId, coordinator } = await scaffoldVerifiedGitTask(db, {
      withWorker: false,
    });
    const { runtimeId, apiKey } = await createTestRuntime(db, { accountId });
    const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
    clients.push(ws);
    await once(ws, "open");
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
          capabilities: [],
        }),
      ),
    );
    await ws.waitForAdmission();
    const authority = must(connection.authorityForRuntime(runtimeId), "missing authority");
    connection.markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
    const hint = {
      type: "RepoFetchDue" as const,
      agentId: String(coordinator.id),
      executionGeneration: 2,
      spawnIncarnationId: crypto.randomUUID(),
    };
    await db.update(tasks).set({ runtimeId }).where(eq(tasks.id, taskId));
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
    const sent: string[] = [];
    ws.on("message", (raw) => {
      const bytes = Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw);
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(
        JSON.parse(bytes.toString("utf8")),
      );
      if (!parsed.success) return;
      const { commandId, command } = parsed.data;
      if (command.type !== "ProviderOp" && command.type !== "FetchRepo") return;
      sent.push(command.type);
      const ack = () => {
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId,
            accepted: true,
            result:
              command.type === "ProviderOp"
                ? {
                    ok: true,
                    value: {
                      gitProvider: "github",
                      repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
                      defaultBranch: "main",
                    },
                  }
                : {},
          }),
        );
      };
      if (beforeAck) void beforeAck(command.type).then(ack);
      else ack();
    });
    return {
      runtimeId,
      accountId,
      ws,
      sent,
      refresh: () => handleRepoFetchDue(db, authority, hint),
    };
  }
  for (const boundary of ["ProviderOp", "FetchRepo"] as const) {
    it.each(["commit", "rollback"])("deletion first at " + boundary + ": %s", async (mode) => {
      const sender = await env.session("sender");
      const deletion = await env.session("deletion");
      const a = await checkout(sender.db);
      const b =
        boundary === "FetchRepo" && mode === "commit"
          ? await checkout((await env.session("independent")).db)
          : null;
      const send = connection.sendCommandWithAck;
      let blocked = false;
      checkedSpyOn(connection, "sendCommandWithAck").mockImplementation(async (...args) => {
        if (args[0] !== a.runtimeId || args[1].command.type !== boundary) return send(...args);
        const rollback = new Error("rollback account deletion");
        // Keep the command outside the deletion transaction while it waits on the account.
        const held = barrier();
        const release = barrier();
        const starter = deletion.db
          .transaction(async (tx) => {
            await markAccountHardDeletionStarted(tx, a.accountId);
            held.release();
            await release.wait;
            if (mode === "rollback") throw rollback;
          })
          .catch((error: Error) => {
            if (error !== rollback) throw error;
          });
        await Promise.race([held.wait, starter]);
        const pending = send(...args);
        try {
          expect(await env.waitUntilBlocked(sender, { operation: pending })).toContain(
            deletion.pid,
          );
          blocked = true;
          await socketCheckpoint(a.ws);
          expect(a.sent).toEqual(boundary === "ProviderOp" ? [] : ["ProviderOp"]);
          if (b) {
            expect(b.accountId).not.toBe(a.accountId);
            await b.refresh();
            expect(b.sent).toEqual(["ProviderOp", "FetchRepo"]);
          }
        } finally {
          release.release();
          await starter;
        }
        return pending;
      });
      if (mode === "commit")
        await expect(a.refresh()).rejects.toThrow(
          boundary === "ProviderOp" ? "execution changed" : "Account is being deleted",
        );
      else await a.refresh();
      expect(blocked).toBe(true);
      await socketCheckpoint(a.ws);
      expect(a.sent).toEqual(
        mode === "rollback"
          ? ["ProviderOp", "FetchRepo"]
          : boundary === "ProviderOp"
            ? []
            : ["ProviderOp"],
      );
    });
  }
  it.each(["ProviderOp", "FetchRepo", "relayed FetchRepo"])(
    "holds admission through %s but releases before ACK",
    async (mode) => {
      const sender = await env.session("sender");
      const deletion = await env.session("deletion");
      const boundary = mode === "ProviderOp" ? mode : "FetchRepo";
      let deleting: Promise<void> | undefined;
      const deleted = vi.fn();
      const a = await checkout(sender.db, async (type) => {
        if (type === boundary) await deleting;
      });
      const pair =
        mode === "relayed FetchRepo" ? await socketOwnerTestReplicas(sender.db, a.runtimeId) : null;
      try {
        if (pair) {
          await vi.waitFor(() => {
            expect(pair.caller.remote(a.runtimeId)).toBeDefined();
          });
          const send = connection.sendCommandWithAck;
          checkedSpyOn(connection, "sendCommandWithAck").mockImplementation((...args) => {
            const [
              runtimeId,
              message,
              timeoutMs,
              required,
              authority,
              beforeDispatch,
              dispatchFence,
            ] = args;
            if (message.command.type !== "FetchRepo") return send(...args);
            return pair.caller.send({
              runtimeId,
              message,
              timeoutMs: must(timeoutMs, "missing deadline"),
              requiredCapabilities: typeof required === "string" ? [required] : (required ?? []),
              authority,
              beforeDispatch,
              dispatchFence,
            });
          });
        }
        const socket = must(connection.stubRuntimeSocketForTests(a.runtimeId), "missing socket");
        const write = vi.spyOn(socket, "send");
        // Start deletion after the locked execution check, inside the last credential read.
        const read = credentials.currentCredentialAuthority;
        vi.spyOn(credentials, "currentCredentialAuthority").mockImplementation(async (...args) => {
          if (!deleting && a.sent.length === (boundary === "ProviderOp" ? 0 : 1)) {
            deleting = startAccountHardDeletion(deletion.db, a.accountId).then(() => {
              deleted();
            });
            expect(await env.waitUntilBlocked(deletion, { operation: deleting })).toContain(
              sender.pid,
            );
          }
          return read(...args);
        });
        if (boundary === "ProviderOp")
          await expect(a.refresh()).rejects.toThrow("Account is being deleted");
        else await a.refresh();
        expect(deleted).toHaveBeenCalledOnce();
        expect(a.sent).toEqual(
          boundary === "ProviderOp" ? ["ProviderOp"] : ["ProviderOp", "FetchRepo"],
        );
        const frame = write.mock.calls.findIndex(
          ([data]) => typeof data === "string" && data.includes(boundary),
        );
        expect(frame).toBeGreaterThanOrEqual(0);
        expect(write.mock.invocationCallOrder[frame]).toBeLessThan(
          must(deleted.mock.invocationCallOrder[0], "missing commit"),
        );
        if (pair) expect(pair.admitted.map((r) => r.message.command.type)).toEqual(["FetchRepo"]);
      } finally {
        await pair?.close();
      }
    },
  );
});
