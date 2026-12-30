import { eq } from "drizzle-orm";
import { gitPatConfigSchema } from "@/server/db/json-types";
import { seedTestGitPat } from "../helpers/secrets";
import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import WebSocket from "ws";
import { getAuth } from "@/server/auth/auth";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { startUserWsTestServer } from "../helpers/user-ws-server";
import { publishUserSignal } from "@/server/ui/user-hub";
import { appendTaskEvent } from "@/server/engine/events";
import { accountIntegrations, accounts, members, projects, users } from "@/server/db/schema";
import type { UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "../helpers/user-signals";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { getDb } from "@/server/db/client";
import { journalHeadsResultSchema, type JournalHeadsResult } from "@/lib/journal-heads-wire";

import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";

function wsRawToUtf8(raw: WebSocket.RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: UserSignal) => boolean,
  ms: number,
): Promise<UserSignal> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout waiting for matching message after ${String(ms)}ms`));
    }, ms);
    const onMsg = (raw: WebSocket.RawData) => {
      const text = wsRawToUtf8(raw);
      const signal = parseUserSignalJson(text);
      if (signal && predicate(signal)) {
        cleanup();
        resolve(signal);
      }
    };
    const onErr = (e: Error) => {
      cleanup();
      reject(e);
    };
    const onClose = () => {
      onErr(new Error("socket closed before matching user signal"));
    };
    function cleanup() {
      clearTimeout(timer);
      ws.off("message", onMsg);
      ws.off("error", onErr);
      ws.off("close", onClose);
    }
    ws.on("message", onMsg);
    ws.on("error", onErr);
    ws.on("close", onClose);
  });
}

// The connect-time notice frame is sent after every membership subscriber is registered.
// Attach this listener immediately after constructing the client, before it can open.
function waitForUserReady(ws: WebSocket, accountId: string): Promise<UserSignal> {
  return waitForMessage(
    ws,
    (signal) => signal.type === "noticesChanged" && signal.accountId === accountId,
    5000,
  );
}

function collectMessagesUntil(
  ws: WebSocket,
  predicate: (messages: UserSignal[]) => boolean,
): Promise<UserSignal[]> {
  return new Promise((resolve, reject) => {
    const messages: UserSignal[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("timeout collecting expected user signals after 5000ms"));
    }, 5000);
    const onMsg = (raw: WebSocket.RawData) => {
      const signal = parseUserSignalJson(wsRawToUtf8(raw));
      if (signal) {
        messages.push(signal);
        if (predicate(messages)) {
          cleanup();
          resolve(messages);
        }
      }
    };
    const onErr = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      onErr(new Error("socket closed before expected user signals"));
    };
    function cleanup() {
      clearTimeout(timer);
      ws.off("message", onMsg);
      ws.off("error", onErr);
      ws.off("close", onClose);
    }
    ws.on("message", onMsg);
    ws.on("error", onErr);
    ws.on("close", onClose);
  });
}

describe("User WebSocket /ws/user", () => {
  it("closes with 1008 Unauthorized when no session", async () => {
    const { pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    let client: WebSocket | undefined;
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin() },
      });
      client = ws;
      const code = await new Promise<number>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("close timeout"));
        }, 5000);
        ws.once("close", (c) => {
          clearTimeout(t);
          resolve(c);
        });
        ws.once("error", (e) => {
          clearTimeout(t);
          reject(e);
        });
      });
      expect(code).toBe(1008);
    } finally {
      client?.terminate();
      try {
        await close();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("happy path — authenticated socket receives manually-published signals", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    let client: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "ws-signal@example.com",
        password: "password12345",
        handle: "wssignaluser",
        organizationHandle: "ws-signal-org",
      });
      await db.insert(projects).values({
        id: "test-project",
        slug: "test-project",
        accountId: organizationId,
        createdAt: new Date(),
      });

      const cookie = headers.get("cookie") ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });
      client = ws;

      await waitForUserReady(ws, organizationId);

      // Publish a signal directly and verify socket receives it
      const messagePromise = waitForMessage(ws, (msg) => msg.type === "taskListChanged", 2000);

      await publishUserSignal(getDb(), organizationId, {
        type: "taskListChanged",
        projectId: "test-project",
      });

      const signal = await messagePromise;
      expect(signal.type).toBe("taskListChanged");
      if (signal.type === "taskListChanged") {
        expect(signal.projectId).toBe("test-project");
      }
    } finally {
      client?.terminate();
      try {
        await close();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it.each(["override", "project deletion"] as const)(
    "publishes fresh git notices to the same socket after %s",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      const { port, close } = await startUserWsTestServer();
      let client: WebSocket | undefined;
      try {
        const login = "git-notice-viewer@example.com";
        const { headers, organizationId: accountId } = await signUpAndCreateOrganization({
          auth: await getAuth(),
          email: login,
          password: "password12345",
          handle: "git-notice-viewer",
          organizationHandle: "git-notices-org",
        });
        const deleting = change === "project deletion";
        const projectId = ulid();
        const peerId = ulid();
        await db.insert(projects).values({
          id: projectId,
          accountId,
          slug: "git-notices",
        });
        if (!deleting) {
          const remote = await attachFixtureRepository(
            db,
            { accountId, projectId },
            {
              repoUrl: "https://github.com/acme/notices",
              forgeRepoId: "7",
            },
          );
          const id = await seedTestGitPat(db, {
            accountId,
            gitProvider: remote.gitProvider,
            origin: remote.origin,
            projectIds: [projectId],
            repositories: [remote],
          });
          const [row] = await db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, id));
          const config = gitPatConfigSchema.parse(row?.config);
          await db
            .update(accountIntegrations)
            .set({
              config: {
                ...config,
                owner: { ...config.owner, email: "bot@example.com" },
              },
            })
            .where(eq(accountIntegrations.id, id));
        }
        await db.insert(users).values({
          id: peerId,
          name: "git-notice-peer",
          email: "git-notice-peer@example.com",
          gitEmail: deleting ? login : null,
        });
        await db.insert(members).values({
          id: ulid(),
          organizationId: accountId,
          userId: peerId,
          role: "member",
          createdAt: new Date(),
        });

        const caller = appRouter.createCaller(await createTRPCContext(headers));
        const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
          headers: { Origin: resolvePublicOrigin(), Cookie: headers.get("cookie") ?? "" },
        });
        client = ws;
        const key = deleting
          ? `duplicateGitEmail:${accountId}:${login}`
          : `missingGitIdentity:${accountId}:${projectId}`;
        const expectKeys = (signal: UserSignal, keys: string[]) => {
          if (signal.type !== "noticesChanged") throw new Error("Expected a notice snapshot");
          expect(signal.notices.map((notice) => notice.key)).toEqual(keys);
        };
        expectKeys(await waitForUserReady(ws, accountId), [key]);

        if (deleting) {
          const [cleared, result] = await Promise.all([
            waitForUserReady(ws, accountId),
            caller.project.deleteForAccount({ id: projectId, accountId }),
          ]);
          expect(result.status).toBe("deleted");
          expectKeys(cleared, []);
        } else {
          // The effective address does not change, but the stored choice does.
          const [cleared] = await Promise.all([
            waitForUserReady(ws, accountId),
            caller.user.setProjectGitEmail({ projectId, gitEmail: login }),
          ]);
          expectKeys(cleared, []);

          const [raised] = await Promise.all([
            waitForUserReady(ws, accountId),
            caller.user.setProjectGitEmail({ projectId, gitEmail: null }),
          ]);
          expectKeys(raised, [key]);
        }
      } finally {
        client?.terminate();
        try {
          await close();
        } finally {
          await destroyTestDatabase(pglite);
        }
      }
    },
  );

  it("account isolation: org A socket does NOT receive signals broadcast to org B, but DOES receive signals to org A", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    let client: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const orgA = await signUpAndCreateOrganization({
        auth,
        email: "org-a@example.com",
        password: "password12345",
        handle: "org-a-user",
        organizationHandle: "org-a",
      });

      const orgB = await signUpAndCreateOrganization({
        auth,
        email: "org-b@example.com",
        password: "password12345",
        handle: "org-b-user",
        organizationHandle: "org-b",
      });
      await db.insert(projects).values([
        { id: "x", slug: "project-x", accountId: orgB.organizationId, createdAt: new Date() },
        { id: "y", slug: "project-y", accountId: orgA.organizationId, createdAt: new Date() },
      ]);

      const cookieA = orgA.headers.get("cookie") ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookieA },
      });
      client = ws;

      await waitForUserReady(ws, orgA.organizationId);

      // Collect messages on org A socket
      const collectPromise = collectMessagesUntil(ws, (messages) =>
        messages.some((msg) => msg.type === "taskListChanged" && msg.projectId === "y"),
      );

      // Publish to org B (should NOT reach org A)
      await publishUserSignal(getDb(), orgB.organizationId, {
        type: "taskListChanged",
        projectId: "x",
      });

      // Publish to org A (should reach org A)
      await publishUserSignal(getDb(), orgA.organizationId, {
        type: "taskListChanged",
        projectId: "y",
      });

      const messages = await collectPromise;
      const projectIds = messages
        .filter(
          (m): m is Extract<UserSignal, { type: "taskListChanged" }> =>
            m.type === "taskListChanged",
        )
        .map((m) => m.projectId);

      // Should receive taskListChanged but only for project "y" (org A), NOT "x" (org B)
      expect(projectIds.length).toBeGreaterThan(0);
      expect(projectIds).toContain("y");
      expect(projectIds).not.toContain("x");
    } finally {
      client?.terminate();
      try {
        await close();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("happy path — appendTaskEvent fires taskListChanged + taskCardChanged", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    let client: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "ws-append@example.com",
        password: "password12345",
        handle: "wsappenduser",
        organizationHandle: "ws-append-org",
      });

      // Create a project directly in DB
      const projectId = crypto.randomUUID();
      await db.insert(projects).values({
        id: projectId,
        slug: "append-proj",
        accountId: organizationId,
        createdAt: new Date(),
      });
      await provisionTestAccountKeys(db, organizationId);
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/test/repo", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: projectId,
        plaintext: "test-token",
      });

      // Create a task directly in DB
      const taskId = crypto.randomUUID();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          slug: "append-task",
          number: 1,
          title: "Append Task",
          content: "Test",
          brief: "brief",
          requirePlanApproval: false,
          dirty: false,
          createdBy: userId,
          createdAt: new Date(),

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `test:ws-user:${taskId}`,
        ingress: "browser",

        receipt: { scope: "project", scopeId: projectId },
      });

      // Open WebSocket with auth
      const cookie = headers.get("cookie") ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });
      client = ws;

      await waitForUserReady(ws, organizationId);

      // Collect messages while we trigger the event
      const collectPromise = collectMessagesUntil(
        ws,
        (messages) =>
          messages.some((msg) => msg.type === "taskListChanged") &&
          messages.some((msg) => msg.type === "taskCardChanged"),
      );

      // Trigger UserCreateTask event which should emit taskListChanged +
      // taskCardChanged signals (the per-task `taskChanged` tag is now delivered
      // as a precise card delta rather than a coarse invalidation hint).
      await appendTaskEvent(db, {
        taskId,
        agentId: null,
        eventType: "UserCreateTask",
        source: "user",
        payload: {
          type: "UserCreateTask",
          userId: "test-user",
          number: "1",
          status: "created",
          requirePlanApproval: "false",
        },
      });

      const messages = await collectPromise;
      const types = messages.map((m) => m.type);

      // Assert we received both taskListChanged and taskCardChanged
      expect(types).toContain("taskListChanged");
      expect(types).toContain("taskCardChanged");

      // Verify the task-specific signal has correct IDs + a card payload
      const cardMsg = messages.find((m) => m.type === "taskCardChanged");
      if (cardMsg?.type === "taskCardChanged") {
        expect(cardMsg.taskId).toBe(taskId);
        expect(cardMsg.projectId).toBe(projectId);
        expect(cardMsg.card?.id).toBe(taskId);
      }
    } finally {
      client?.terminate();
      try {
        await close();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("multi-org: socket receives signals for non-active org the user belongs to", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    let client: WebSocket | undefined;
    try {
      const auth = await getAuth();
      // Sign up user with their primary org (becomes active org)
      const {
        headers,
        organizationId: orgA,
        userId,
      } = await signUpAndCreateOrganization({
        auth,
        email: "multi-org@example.com",
        password: "password12345",
        handle: "multiorguser",
        organizationHandle: "multi-org-a",
      });

      // Create a second org and add the user as a member
      const orgBId = ulid();
      await db.insert(accounts).values({
        id: orgBId,
        slug: "multi-org-b",
        createdAt: new Date(),
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: orgBId,
        userId,
        role: "member",
        createdAt: new Date(),
      });
      await db.insert(projects).values({
        id: "org-b-project",
        slug: "org-b-project",
        accountId: orgBId,
        createdAt: new Date(),
      });

      // Connect WS while active org is orgA
      const cookie = headers.get("cookie") ?? "";
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: cookie },
      });
      client = ws;

      await waitForUserReady(ws, orgA);

      // Publish to orgB (non-active) — should still reach the socket
      const messagePromise = waitForMessage(ws, (msg) => msg.type === "taskListChanged", 2000);

      await publishUserSignal(getDb(), orgBId, {
        type: "taskListChanged",
        projectId: "org-b-project",
      });

      const signal = await messagePromise;
      expect(signal.type).toBe("taskListChanged");
      if (signal.type === "taskListChanged") {
        expect(signal.projectId).toBe("org-b-project");
      }

      // Sanity: orgA signals also arrive
      const orgAPromise = waitForMessage(ws, (msg) => msg.type === "projectListChanged", 2000);
      await publishUserSignal(getDb(), orgA, { type: "projectListChanged" });
      await orgAPromise;
    } finally {
      client?.terminate();
      try {
        await close();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });

  it("answers a journalHeads request sent right after open with the stale tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startUserWsTestServer();
    let client: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth,
        email: "ws-heads@example.com",
        password: "password12345",
        handle: "wsheadsuser",
        organizationHandle: "ws-heads-org",
      });
      const projectId = crypto.randomUUID();
      await db.insert(projects).values({
        id: projectId,
        slug: "heads-proj",
        accountId: organizationId,
        createdAt: new Date(),
      });
      await provisionTestAccountKeys(db, organizationId);
      await attachFixtureRepository(
        db,
        { accountId: organizationId, projectId },
        { repoUrl: "https://github.com/test/repo", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: organizationId,
        projectId: projectId,
        plaintext: "test-token",
      });
      const taskIds = [crypto.randomUUID(), crypto.randomUUID()];
      for (const [i, taskId] of taskIds.entries()) {
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id: taskId,
            projectId,
            slug: `heads-task-${String(i)}`,
            number: i + 1,
            title: "Heads Task",
            content: "Test",
            brief: "brief",
            requirePlanApproval: false,
            dirty: false,
            createdBy: userId,
            createdAt: new Date(),
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:ws-user-heads:${taskId}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: projectId },
        });
      }
      const [staleTask, emptyTask] = taskIds as [string, string];
      await appendTaskEvent(db, {
        taskId: staleTask,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId, text: "hello" },
      });

      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
        headers: { Origin: resolvePublicOrigin(), Cookie: headers.get("cookie") ?? "" },
      });
      client = ws;
      const ready = waitForUserReady(ws, organizationId);
      const reply = new Promise<JournalHeadsResult>((resolve, reject) => {
        const t = setTimeout(() => {
          reject(new Error("journalHeadsResult timeout"));
        }, 5000);
        ws.on("message", (raw) => {
          const parsed = journalHeadsResultSchema.safeParse(JSON.parse(wsRawToUtf8(raw)));
          if (!parsed.success) return;
          clearTimeout(t);
          resolve(parsed.data);
        });
        ws.once("error", reject);
      });
      // Sent on open, while the server may still be resolving the session.
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "journalHeads",
            requestId: "r1",
            verbosity: "verbose",
            cursors: [
              { taskId: staleTask, cursor: null },
              { taskId: emptyTask, cursor: null },
            ],
          }),
        );
      });
      const [result] = await Promise.all([reply, ready]);
      expect(result).toEqual({
        type: "journalHeadsResult",
        requestId: "r1",
        stale: [staleTask],
      });
    } finally {
      client?.terminate();
      try {
        await close();
      } finally {
        await destroyTestDatabase(pglite);
      }
    }
  });
});
