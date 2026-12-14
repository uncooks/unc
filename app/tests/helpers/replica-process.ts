import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { reserveDevServerRequest } from "@/server/runtime/dev-server-waiter";
/** Two-process acceptance fixture. Runs under tsx with real PostgreSQL, Redis and S3. */
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { serverEnv } from "@/env/server";
import { getDb, closeProdPool } from "@/server/db/client";
import { tasks, members } from "@/server/db/schema";
import { ReplicaTransport, type ReplicaIo } from "@/server/replica/transport";
import { createRedisIo } from "@/server/replica/redis";
import { startRuntimeReplicas } from "@/server/replica/runtime-start";
import { startBrowserPublications } from "@/server/replica/browser-start";
import {
  attachRuntimeWebSocket,
  authorityForRuntime,
  isRuntimeConnected,
} from "@/server/runtime/connection";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { tryHandleUiUpgrade, browserRuntimePolicy } from "@/server/ui/connection";
import { tryHandleUserUpgrade } from "@/server/ui/user-connection";
import { publishUiTaskRaw } from "@/server/ui/hub";
import { publishUserSignal } from "@/server/ui/user-hub";
import {
  raiseNotification,
  publishNotificationSnapshots,
} from "@/server/notifications/notifications";
import {
  sendRuntimeCommand,
  ptyResizeCommand,
  runDevServerCommand,
} from "@/server/runtime/commands";
import { registerDevServerHint, waitForDevServer } from "@/server/runtime/dev-server-waiter";
import { getFileStorage } from "@/server/storage";
import { flushBackgroundWork } from "@/server/engine/background";

async function main() {
  const env = serverEnv();
  if (!env.UNC_REDIS_URL || env.FILE_STORAGE_BACKEND !== "s3")
    throw new Error("Replica fixture requires Redis and S3");
  let lost = false,
    publisherFails = false,
    actualReady = false;
  let notifyReady: (ready: boolean) => void = () => undefined;
  const real = createRedisIo(env.UNC_REDIS_URL, env.UNC_REDIS_PREFIX);
  const io: ReplicaIo = {
    ...real,
    start: (receive, ready) =>
      real.start(
        (text) => {
          if (!lost) receive(text);
        },
        (value) => {
          actualReady = value;
          notifyReady = ready;
          ready(value && !lost);
        },
      ),
    publish: (text, lane, deadline) => {
      if (publisherFails && text.includes('"topic":"browser"'))
        return Promise.reject(new Error("Injected publisher outage"));
      return real.publish(text, lane, deadline);
    },
  };
  const transport = new ReplicaTransport(io);
  Object.assign(globalThis, { __replicaTransport: transport });
  await transport.start();
  const browsers = await startBrowserPublications();
  const runtimes = await startRuntimeReplicas();
  const db = getDb();
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  attachRuntimeWebSocket(server, runtimeWebSocketDeps, (req, socket, head) => {
    if (tryHandleUiUpgrade(req, socket, head) || tryHandleUserUpgrade(req, socket, head)) return;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Replica fixture listen failed");
  process.send?.({ type: "ready", port: address.port, pid: process.pid });

  const requestSchema = z.object({
    id: z.string(),
    action: z.enum([
      "ready",
      "publish",
      "command",
      "devServer",
      "fault",
      "storagePut",
      "storageRead",
      "revoke",
      "close",
    ]),
    runtimeId: z.string().optional(),
    taskId: z.string().optional(),
    accountId: z.string().optional(),
    projectId: z.string().optional(),
    userId: z.string().optional(),
    membershipId: z.string().optional(),
    agentId: z.number().optional(),
    incarnation: z.string().optional(),
    title: z.string().optional(),
    rows: z.number().optional(),
    key: z.string().optional(),
    mode: z.enum(["receive-off", "receive-on", "publisher-off", "publisher-on"]).optional(),
  });
  function required<T>(value: T | undefined): T {
    if (value === undefined) throw new Error("Missing fixture argument");
    return value;
  }
  async function run(input: z.infer<typeof requestSchema>) {
    switch (input.action) {
      case "ready":
        return { connected: isRuntimeConnected(required(input.runtimeId)) };
      case "fault":
        if (input.mode === "receive-off") {
          lost = true;
          notifyReady(false);
        }
        if (input.mode === "receive-on") {
          lost = false;
          notifyReady(actualReady);
        }
        if (input.mode === "publisher-off") publisherFails = true;
        if (input.mode === "publisher-on") publisherFails = false;
        return null;
      case "publish": {
        const taskId = required(input.taskId),
          userId = required(input.userId),
          accountId = required(input.accountId);
        const title = required(input.title);
        const keys = await db.transaction(async (tx) => {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(eq(tasks.id, taskId))
            .for(TASK_ROW_LOCK);
          await tx.update(tasks).set({ title }).where(eq(tasks.id, taskId));
          return raiseNotification(tx, {
            userId,
            taskId,
            category: "question",
            subjectRef: "fixture",
            title,
            body: title,
            url: "/fixture",
          });
        });
        await publishUiTaskRaw(db, taskId, JSON.stringify({ type: "fixtureMutation", title }));
        await publishUserSignal(db, accountId, {
          type: "taskListChanged",
          projectId: required(input.projectId),
        });
        await publishNotificationSnapshots(db, keys);
        return null;
      }
      case "revoke": {
        await db
          .delete(members)
          .where(
            and(
              eq(members.id, required(input.membershipId)),
              eq(members.userId, required(input.userId)),
            ),
          );
        return null;
      }
      case "command":
      case "devServer": {
        const runtimeId = required(input.runtimeId),
          agentId = required(input.agentId),
          taskId = required(input.taskId);
        const authority = authorityForRuntime(runtimeId);
        if (!authority) throw new Error("Runtime unavailable");
        const witness = {
          userId: required(input.userId),
          membershipId: required(input.membershipId),
          accountId: required(input.accountId),
          projectId: required(input.projectId),
          taskId,
          agentId,
          runtimeId,
          executionGeneration: 0,
          turnIncarnationId: required(input.incarnation),
        };
        const before = browserRuntimePolicy.before({ db, authority }, witness);
        const fence = browserRuntimePolicy.fence({ db, authority }, witness);
        if (input.action === "command")
          return sendRuntimeCommand(
            runtimeId,
            ptyResizeCommand(String(agentId), input.rows ?? 50, 120, {
              expectedExecutionGeneration: 0,
              expectedSpawnIncarnationId: witness.turnIncarnationId,
            }),
            10_000,
            authority,
            undefined,
            before,
            fence,
          );
        const id = crypto.randomUUID();
        const owner = {
          id,
          taskId,
          agentId,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: witness.turnIncarnationId,
        };
        await reserveDevServerRequest(owner);
        const hint = registerDevServerHint(id);
        const deadline = Date.now() + 120_000;
        try {
          await sendRuntimeCommand(
            runtimeId,
            runDevServerCommand(String(agentId), id, "preview", "/workspace", {
              executionGeneration: 0,
              spawnIncarnationId: witness.turnIncarnationId,
            }),
            10_000,
            authority,
          );
          return { url: await waitForDevServer(db, owner, hint.settled, deadline) };
        } finally {
          hint.release();
        }
      }
      case "storagePut": {
        const bytes = Buffer.from(required(input.title));
        return getFileStorage().put(required(input.key), bytes, { contentLength: bytes.length });
      }
      case "storageRead":
        return {
          contents: (await buffer(await getFileStorage().read(required(input.key)))).toString(),
        };
      case "close":
        await browsers.close();
        await runtimes.close();
        await transport.close();
        server.closeAllConnections();
        server.close();
        await flushBackgroundWork();
        await closeProdPool();
        setTimeout(() => process.exit(0), 20);
        return null;
    }
  }
  process.on("message", (value) => {
    const input = requestSchema.parse(value);
    void run(input).then(
      (result) => process.send?.({ id: input.id, result }),
      (error: Error) =>
        process.send?.({ id: input.id, error: { name: error.name, message: error.message } }),
    );
  });
}
void main().catch((error: Error) => {
  console.error(error);
  process.exit(1);
});
