import { sealTestSecret } from "../helpers/secrets";
import { getDb } from "@/server/db/client";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { hashPassword } from "better-auth/crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { credentialAccountIdentity } from "@/server/auth/credential-provider";
import {
  agents,
  credentialAccounts,
  members,
  roles,
  uiMembershipInvalidations,
  users,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import {
  addPtyStreamer,
  publishPtyOutput,
  publishUiTaskEvent,
  publishUiTaskRaw,
  uiSubscriberCountForTests,
  uiSubscriberEntriesForTests,
  type EventRow,
} from "@/server/ui/hub";
import {
  pollUiMembershipInvalidations,
  setBeforeLocalMembershipInvalidationForTests,
} from "@/server/ui/membership-invalidation";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { startUiWsTestServer } from "../helpers/ui-ws-server";
import { must, waitFor } from "../helpers/assert";

interface OpenSocket {
  ws: WebSocket;
  messages: string[];
}

const sockets: WebSocket[] = [];

afterEach(() => {
  setBeforeLocalMembershipInvalidationForTests(undefined);
  for (const socket of sockets.splice(0)) socket.terminate();
});

function rawToText(raw: WebSocket.RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function openUiSocket(port: number, cookie: string, taskId: string): Promise<OpenSocket> {
  const ws = new WebSocket(
    `ws://127.0.0.1:${String(port)}/ws/ui?taskId=${encodeURIComponent(taskId)}`,
    { headers: { Origin: resolvePublicOrigin(), Cookie: cookie } },
  );
  sockets.push(ws);
  const messages: string[] = [];
  ws.on("message", (raw) => {
    messages.push(rawToText(raw));
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  return { ws, messages };
}

function closedCode(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("close timeout"));
    }, 5_000);
    ws.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function addMemberWithSession(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  accountId: string,
): Promise<{ cookie: string; membershipId: string; userId: string }> {
  const userId = ulid();
  const membershipId = ulid();
  const email = `offboard-${userId.toLowerCase()}@example.com`;
  const password = "password12345";
  await db.insert(users).values({
    id: userId,
    name: `offboard-${userId}`,
    email,
    emailVerified: true,
  });
  await db.insert(credentialAccounts).values({
    id: ulid(),
    ...credentialAccountIdentity(userId),
    userId,
    password: await hashPassword(password),
  });
  await db.insert(members).values({
    id: membershipId,
    organizationId: accountId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  const response = await (
    await getAuth()
  ).api.signInEmail({
    body: { email, password },
    asResponse: true,
  });
  const token = response.headers
    .get("set-cookie")
    ?.match(/better-auth\.session_token=([^;]+)/)?.[1];
  if (!token) throw new Error("member session cookie missing");
  return {
    cookie: `better-auth.session_token=${token}`,
    membershipId,
    userId,
  };
}

function transcriptRow(taskId: string, userId: string): EventRow {
  return {
    id: ulid(),
    taskId,
    agentId: null,
    channelId: null,
    dedupeKey: null,
    followupInputEnqueuedAt: null,
    followupRepairAt: null,
    followupRepairClaimToken: null,
    followupRepairClaimUntil: null,
    followupRetryAttempts: 0,
    followupRetryFirstFailedAt: null,
    followupRetryNotBefore: null,
    followupRetryGaveUpAt: null,
    followupRetryLastError: null,
    lifecycleSubjectKind: null,
    lifecycleTaskId: null,
    lifecycleAgentId: null,
    previousLifecycleEventId: null,
    eventType: "UserChat",
    source: "user",
    payload: { type: "UserChat", userId, text: "post-removal transcript" },
    createdAt: new Date(),
  };
}

describe("/ws/ui membership offboarding", () => {
  it("denies every post-removal fan-out and closes stale sockets while current members stay live", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startUiWsTestServer();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "offboard-owner@example.com",
        password: "password12345",
        handle: "offboard-owner",
        organizationHandle: "offboard-org",
      });
      const ownerCookie = owner.headers.get("cookie") ?? "";
      const member = await addMemberWithSession(db, owner.organizationId);
      const ownerContext = await createTRPCContext(owner.headers);
      ownerContext.db = db;
      const ownerCaller = appRouter.createCaller(ownerContext);
      const project = must(
        await ownerCaller.project.createForAccount({
          accountId: owner.organizationId,
          slug: "offboard-project",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(getDb(), owner.organizationId, "tok"),
        }),
        "project",
      );
      const task = async (slug: string) =>
        must(
          await ownerCaller.task.create({
            projectId: project.id,
            slug,
            title: slug,
            content: slug,
          }),
          slug,
        );
      const transcriptTask = await task("offboard-transcript");
      const viewsTask = await task("offboard-views");
      const ptyTask = await task("offboard-pty");
      const pollTask = await task("offboard-poll");
      const { runtimeId: ptyRuntimeId } = await createTestRuntime(db, {
        accountId: owner.organizationId,
      });
      const ptyRoleId = must(
        (
          await db
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.projectId, project.id))
            .limit(1)
        )[0],
        "PTY role",
      ).id;
      const ptyIncarnationId = crypto.randomUUID();
      const [ptyAgent] = await db
        .insert(agents)
        .values({
          taskId: ptyTask.id,
          runtimeId: ptyRuntimeId,
          roleId: ptyRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
          worktreePath: "",
          branchName: "",
          wireName: "pty-owner",
          instanceIndex: 1,
          executionGeneration: 7,
          turnIncarnationId: ptyIncarnationId,
        })
        .returning({ id: agents.id });
      if (!ptyAgent) throw new Error("PTY agent missing");
      const ptyWitness = {
        agentId: String(ptyAgent.id),
        runtimeId: ptyRuntimeId,
        executionGeneration: 7,
        turnIncarnationId: ptyIncarnationId,
      };

      const removedTranscript = await openUiSocket(server.port, member.cookie, transcriptTask.id);
      const ownerTranscript = await openUiSocket(server.port, ownerCookie, transcriptTask.id);
      const removedViews = await openUiSocket(server.port, member.cookie, viewsTask.id);
      const ownerViews = await openUiSocket(server.port, ownerCookie, viewsTask.id);
      const removedPty = await openUiSocket(server.port, member.cookie, ptyTask.id);
      const ownerPty = await openUiSocket(server.port, ownerCookie, ptyTask.id);
      const ownerOtherPty = await openUiSocket(server.port, ownerCookie, ptyTask.id);
      const removedPoll = await openUiSocket(server.port, member.cookie, pollTask.id);
      const ownerPoll = await openUiSocket(server.port, ownerCookie, pollTask.id);
      await waitFor(
        () =>
          uiSubscriberCountForTests(transcriptTask.id) === 2 &&
          uiSubscriberCountForTests(viewsTask.id) === 2 &&
          uiSubscriberCountForTests(ptyTask.id) === 3 &&
          uiSubscriberCountForTests(pollTask.id) === 2,
        { timeout: 5_000, message: "UI sockets did not finish catch-up registration" },
      );
      const opened = [
        removedTranscript,
        ownerTranscript,
        removedViews,
        ownerViews,
        removedPty,
        ownerPty,
        ownerOtherPty,
        removedPoll,
        ownerPoll,
      ];
      // A non-zero subscriber count does NOT mean catch-up has been delivered.
      // `ui/connection.ts` writes the catch-up frames to the socket and only
      // then calls `registerUiTaskSubscriber`, so the count above proves the
      // server sent them — the client may still be receiving them. Clearing
      // `messages` at that moment drops what has arrived and leaves the rest in
      // flight, and those late frames then surface in the post-removal
      // assertions as a phantom leak (a task-creation `TaskStateTransition`,
      // which is exactly what catch-up replays).
      //
      // Push one more frame per task and wait for it. Delivery on a single
      // socket is ordered, so its arrival proves every catch-up frame ahead of
      // it has already arrived, and the clear below is then race-free.
      const barrier = ulid();
      for (const barrierTask of [transcriptTask, viewsTask, ptyTask, pollTask]) {
        await publishUiTaskRaw(
          db,
          barrierTask.id,
          JSON.stringify({ type: "TaskViews", taskId: barrierTask.id, patch: barrier }),
        );
      }
      await waitFor(
        () => opened.every((socket) => socket.messages.some((m) => m.includes(barrier))),
        { timeout: 5_000, message: "catch-up barrier frame did not reach every socket" },
      );
      for (const socket of opened) {
        socket.messages.length = 0;
      }

      const ptySubscribers = uiSubscriberEntriesForTests(ptyTask.id);
      const removedPtyServer = must(
        ptySubscribers.find((entry) => entry.identity.userId === member.userId),
        "removed PTY server socket",
      );
      const ownerPtyServers = ptySubscribers.filter(
        (entry) => entry.identity.userId === owner.userId,
      );
      addPtyStreamer(ptyTask.id, removedPtyServer.ws, ptyWitness, ulid());
      addPtyStreamer(
        ptyTask.id,
        must(ownerPtyServers[0], "owner PTY server socket").ws,
        ptyWitness,
        ulid(),
      );
      addPtyStreamer(
        ptyTask.id,
        must(ownerPtyServers[1], "other owner PTY server socket").ws,
        { ...ptyWitness, agentId: String(ptyAgent.id + 1) },
        ulid(),
      );

      let releaseLocalDelivery: () => void = () => undefined;
      const localDeliveryBlocked = new Promise<void>((resolve) => {
        setBeforeLocalMembershipInvalidationForTests(async () => {
          resolve();
          await new Promise<void>((release) => {
            releaseLocalDelivery = release;
          });
        });
      });
      const remove = ownerCaller.member.remove({
        accountId: owner.organizationId,
        memberId: member.membershipId,
      });
      await localDeliveryBlocked;
      expect(
        await db
          .select({ membershipId: uiMembershipInvalidations.membershipId })
          .from(uiMembershipInvalidations)
          .where(eq(uiMembershipInvalidations.membershipId, member.membershipId)),
      ).toEqual([{ membershipId: member.membershipId }]);

      const removedTranscriptClose = closedCode(removedTranscript.ws);
      const removedViewsClose = closedCode(removedViews.ws);
      const removedPtyClose = closedCode(removedPty.ws);
      const removedPollClose = closedCode(removedPoll.ws);
      await publishUiTaskEvent(db, transcriptRow(transcriptTask.id, owner.userId));
      await publishUiTaskRaw(
        db,
        viewsTask.id,
        JSON.stringify({ type: "TaskViews", taskId: viewsTask.id, patch: "secret" }),
      );
      // PTY output is the one frame that is NOT ordered against the delete.
      // Its fan-out is synchronous and lock-free by design, so a chunk
      // published in this window — after the membership row is gone, before
      // any instance has closed the socket — still reaches the removed viewer.
      // That is the accepted exposure, bounded by the 250 ms poll below.
      publishPtyOutput(ptyWitness, "pre-invalidation pty");
      // This pass represents another app instance observing the durable row.
      // Local member.remove delivery is still paused above.
      await pollUiMembershipInvalidations(db);
      releaseLocalDelivery();
      await expect(remove).resolves.toEqual({ removed: true });

      expect(await removedTranscriptClose).toBe(1008);
      expect(await removedViewsClose).toBe(1008);
      expect(await removedPtyClose).toBe(1008);
      expect(await removedPollClose).toBe(1008);
      expect(removedTranscript.messages).toEqual([]);
      expect(removedViews.messages).toEqual([]);
      expect(removedPoll.messages).toEqual([]);
      // Delivery on one socket is ordered, so a frame queued before the 1008
      // close has already arrived by the time the close resolves.
      expect(removedPty.messages).toEqual([
        JSON.stringify({
          type: "PtyOutput",
          agentId: String(ptyAgent.id),
          data: "pre-invalidation pty",
        }),
      ]);

      await waitFor(() => ownerPty.messages.length + ownerOtherPty.messages.length === 1, {
        timeout: 2_000,
        message: "matching owner PTY socket did not receive the pre-invalidation chunk",
      });
      const matchingOwnerPty = ownerPty.messages.length === 1 ? ownerPty : ownerOtherPty;
      const otherOwnerPty = matchingOwnerPty === ownerPty ? ownerOtherPty : ownerPty;

      // Past the close, the window is shut: the socket is no longer OPEN, so
      // the fan-out skips it with no database round trip of any kind.
      publishPtyOutput(ptyWitness, "post-invalidation pty");
      await waitFor(() => matchingOwnerPty.messages.length === 2, {
        timeout: 2_000,
        message: "owner PTY socket did not receive the post-invalidation chunk",
      });
      expect(removedPty.messages).toHaveLength(1);

      await waitFor(() => ownerTranscript.messages.length === 1, {
        timeout: 2_000,
        message: "authorized transcript control frame did not arrive",
      });
      await waitFor(() => ownerViews.messages.length === 1, {
        timeout: 2_000,
        message: "authorized TaskViews control frame did not arrive",
      });

      expect(ownerTranscript.messages).toHaveLength(1);
      expect(JSON.parse(ownerTranscript.messages[0] ?? "{}")).toMatchObject({
        eventType: "UserChat",
      });
      expect(ownerViews.messages).toEqual([
        JSON.stringify({ type: "TaskViews", taskId: viewsTask.id, patch: "secret" }),
      ]);
      expect(matchingOwnerPty.messages).toEqual([
        JSON.stringify({
          type: "PtyOutput",
          agentId: String(ptyAgent.id),
          data: "pre-invalidation pty",
        }),
        JSON.stringify({
          type: "PtyOutput",
          agentId: String(ptyAgent.id),
          data: "post-invalidation pty",
        }),
      ]);
      expect(otherOwnerPty.messages).toEqual([]);
      expect(ownerPoll.ws.readyState).toBe(WebSocket.OPEN);

      expect(ownerTranscript.ws.readyState).toBe(WebSocket.OPEN);
      expect(ownerViews.ws.readyState).toBe(WebSocket.OPEN);
      expect(matchingOwnerPty.ws.readyState).toBe(WebSocket.OPEN);
      expect(otherOwnerPty.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      setBeforeLocalMembershipInvalidationForTests(undefined);
      for (const socket of sockets.splice(0)) socket.terminate();
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });
});
