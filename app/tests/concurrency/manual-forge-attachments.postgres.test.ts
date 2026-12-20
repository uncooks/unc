import { seedProjectGitToken } from "../helpers/secrets";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { setTestDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  accountIntegrations,
  agents,
  events,
  integrationOutbox,
  members,
  pendingAgentInputs,
  runtimes,
  schedulerWakeups,
  taskChannels,
  tasks,
  todos,
} from "@/server/db/schema";
import { runInBackground } from "@/server/engine/background";
import { mcpAskUser } from "@/server/engine/todo-create";
import { RuntimeGitProvider } from "@/server/git/provider";
import { forgeConnectionKey } from "@/server/integrations/forge/contracts";
import {
  connectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { stubFakeGithubAppEnv } from "../helpers/fake-github-app";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { checkRuntimeSafety } from "@/server/scheduler/due-work-jobs";
import { resolveTaskState } from "@/server/task-state/resolve";
import { taskRouter } from "@/server/trpc/routers/task";
import { must } from "../helpers/assert";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  attachManualForgeChannel,
  forgeAutomationChoices,
  FORGE_TIME,
} from "../helpers/forge-routing";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { deadlockCount } from "../helpers/postgres-lock-probes";
import { createTestRuntime, offboardRuntimeAssignee } from "../helpers/runtime-fixtures";

vi.mock("@/server/engine/background", async (original) => ({
  ...(await original<typeof import("@/server/engine/background")>()),
  runInBackground: vi.fn(),
}));

const repoUrl = "https://github.com/o/r";
const issueUrl = (number: number) => `${repoUrl}/issues/${number}`;

function caller(session: PostgresSession, s: ScaffoldResult) {
  const now = new Date();
  return taskRouter.createCaller({
    db: session.db,
    session: {
      session: {
        id: `attachment-race-${s.taskId}`,
        userId: s.userId,
        token: "test",
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + 86_400_000),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "testuser",
        email: "testuser@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}

describePostgres("manual forge attachment lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let holder: PostgresSession;
  let peer: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "manual_forge_attach", schema: { kind: "app" } });
    seed = await env.session("seed");
    actor = await env.session("attach-or-detach");
    holder = await env.session("task-lock");
    peer = await env.session("rebind-or-revoke");
    setTestDb(seed.db);
    ensureRoutingProviders();
  });

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture(coordinatorState: "working" | "idle" | "unknown" = "working") {
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState,
      repository: { repoUrl, forgeRepoId: "7" },
    });
    await seedProjectGitToken(seed.db, s);
    const read = vi
      .spyOn(RuntimeGitProvider.prototype, "readForgeItem")
      .mockImplementation(({ targetKind, number }) =>
        Promise.resolve({
          item: {
            targetKind,
            number,
            title: "Attachment",
            url: issueUrl(number),
            body: "",
            labels: [],
            author: { login: "author", bot: false },
            state: "open",
            createdAt: FORGE_TIME,
            updatedAt: FORGE_TIME,
            confidential: false,
          },
          truncated: false,
        }),
      );
    return { s, read, scope: { taskId: s.taskId, actorUserId: s.userId } };
  }

  async function pinDedicatedCoordinator(s: ScaffoldResult) {
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
      assigneeUserId: s.userId,
    });
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    const wakeups = () =>
      seed.db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId));
    expect(await wakeups()).toEqual([]);
    return { runtimeId, wakeups };
  }

  function scheduledWakeup() {
    return must(
      vi.mocked(runInBackground).mock.calls.find(([label]) => label === "scheduler wakeups"),
      "manual mutation scheduled a post-commit scheduler wakeup",
    )[1];
  }

  async function holdTask(taskId: string) {
    const locked = barrier();
    const release = barrier();
    const operation = holder.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for(TASK_ROW_LOCK);
      locked.release();
      await release.wait;
    });
    const settled = Promise.allSettled([operation]);
    await Promise.race([locked.wait, operation]);
    return {
      release: () => {
        release.release();
      },
      settled,
      operation,
    };
  }

  async function prepareAnswer(s: ScaffoldResult) {
    const question = await mcpAskUser(seed.db, buildMcpSession(s, "coordinator"), {
      user: "testuser",
      questions: [{ content: "Attach this issue?", choices: ["Attach"] }],
    });
    await seed.db
      .update(todos)
      .set({
        channelAttachment: {
          version: 1,
          items: [
            {
              ref: "issue/2",
              provider: "github",
              host: "github.com",
              repoId: "7",
              targetKind: "issue",
              number: 2,
              title: "Attachment",
              url: issueUrl(2),
            },
          ],
          messages: ["Attach this issue?"],
        },
      })
      .where(eq(todos.id, question.todoId));
    const state = must(await resolveTaskState(seed.db, s.taskId), "question task state");
    const action = must(
      state.availableActions.find(
        (item) => item.kind === "answer_question" && item.ownerId === question.todoId,
      ),
      "question action",
    );
    return {
      projectId: s.projectId,
      taskId: s.taskId,
      todoSeq: question.id,
      commandId: ulid(),
      action: toTaskAvailableAction(action),
      answers: ["Attach"],
      attachChannelRefs: ["issue/2"],
      expectedChannelAttachmentVersion: 1,
    };
  }

  it("takes the forge fence before the task lock when a question attachment races with rebind", async () => {
    const { s, read, scope } = await fixture();
    try {
      const existing = await attachManualForgeChannel(seed.db, {
        ...scope,
        url: issueUrl(1),
      });
      stubFakeGithubAppEnv(vi.stubEnv);
      const integrationId = ulid();
      const connectionKey = forgeConnectionKey("github", { via: "installation", integrationId });
      await seed.db.insert(accountIntegrations).values({
        id: integrationId,
        accountId: s.accountId,
        provider: "github_app",
        externalId: "4243",
        displayName: "Test App",
        accessMode: "all_projects",
        config: {
          targetLogin: "o",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: FORGE_TIME,
          capabilities: {
            checkedAt: new Date().toISOString(),
            events: ["issues", "issue_comment", "pull_request", "deployment"],
            permissions: {
              contents: "write",
              workflows: "write",
              metadata: "read",
              issues: "read",
              pull_requests: "read",
              deployments: "read",
            },
            appPermissions: null,
          },
        },
        coverage: [{ repoId: "7", fullName: "o/r", key: "o/r" }],
      });
      const choices = await forgeAutomationChoices(seed.db, s);
      const remote = must(await defaultProjectRemote(seed.db, s), "exact fixture attachment");
      const ref = { accountId: s.accountId, projectId: s.projectId, remoteId: remote.id };
      const { status } = must(
        await getRemoteForgeAutomationStatus(seed.db, ref, s.userId),
        "remote availability",
      );
      const answer = await prepareAnswer(s);
      const before = await deadlockCount(env, [actor, holder, peer]);
      const held = await holdTask(s.taskId);
      const attaching = caller(actor, s).answerUserQuestion(answer);
      type Rebind = Awaited<ReturnType<typeof connectRemoteForgeAutomation>>;
      let rebind: Promise<Rebind> | undefined;
      const attached = Promise.allSettled([attaching]);
      let rebound: Promise<PromiseSettledResult<Rebind>[]> | undefined;
      try {
        expect(await env.waitUntilBlocked(actor, { operation: attaching })).toContain(holder.pid);
        rebind = connectRemoteForgeAutomation(
          peer.db,
          {
            ...choices,
            ...ref,
            expectedEpoch: status.epoch,
            expectedAuthorityVersion: must(status.authorityVersion, "exact authority version"),
          },
          s.userId,
        );
        rebound = Promise.allSettled([rebind]);
        expect(await env.waitUntilBlocked(peer, { operation: rebind })).toContain(actor.pid);
      } finally {
        held.release();
        await Promise.all([held.settled, attached, rebound]);
      }
      await held.operation;
      await expect(attaching).resolves.toBeDefined();
      await expect(rebind).resolves.toMatchObject({ configured: true });
      const rows = await seed.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.taskId, s.taskId));
      expect(rows).toHaveLength(2);
      expect(rows.find((channel) => channel.id === existing.channelId)).toMatchObject({
        status: "active",
        manual: true,
        coordinates: { connectionKey, number: 1 },
      });
      expect(rows.find((channel) => channel.id !== existing.channelId)).toMatchObject({
        status: "active",
        manual: true,
        coordinates: { connectionKey, number: 2 },
      });
      expect(await deadlockCount(env, [actor, holder, peer])).toBe(before);
    } finally {
      vi.unstubAllEnvs();
      read.mockRestore();
    }
  });

  it("refuses detach without side effects when member removal wins the membership lock", async () => {
    const { s, read, scope } = await fixture();
    try {
      const { channelId } = await attachManualForgeChannel(seed.db, {
        ...scope,
        url: issueUrl(1),
      });
      const { runtimeId } = await createTestRuntime(seed.db, {
        accountId: s.accountId,
        assigneeUserId: s.userId,
      });
      // Removing the assignee retires this runtime and must lock the task to clear its pin.
      await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
      const [channel] = await seed.db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, channelId));
      const saved = must(channel, "attached channel");
      const { connectionKey } = saved.coordinates;
      if (typeof connectionKey !== "string") throw new Error("Missing exact channel connection");
      await seed.db.insert(integrationOutbox).values({
        accountId: s.accountId,
        projectId: s.projectId,
        taskId: s.taskId,
        channelId,
        destination: {
          provider: saved.provider,
          kind: saved.kind,
          coordinates: saved.coordinates,
          logicalKey: saved.logicalKey,
          connection: {
            accountId: s.accountId,
            provider: saved.provider,
            connectionKey,
          },
        },
        accessRevision: saved.accessRevision,
        bindingRevision: saved.bindingRevision,
        op: "post",
        payload: { op: "post", text: "Keep this queued" },
        actor: { kind: "system" },
        idempotencyKey: "pending-before-membership-removal",
      });
      const readChannels = () =>
        seed.db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId));
      const readOutbox = () =>
        seed.db.select().from(integrationOutbox).where(eq(integrationOutbox.taskId, s.taskId));
      const readNoticeEvents = () =>
        seed.db
          .select({ key: events.dedupeKey })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")))
          .then((rows) => rows.filter(({ key }) => key?.startsWith("channel-")));
      const readPendingNotices = () =>
        seed.db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, s.taskId),
              eq(pendingAgentInputs.kind, "channel_attached_notice"),
            ),
          );
      const channelsBefore = await readChannels();
      const outboxBefore = await readOutbox();
      const eventsBefore = await readNoticeEvents();
      const inputsBefore = await readPendingNotices();
      expect(channelsBefore).toMatchObject([{ id: channelId, status: "active", manual: true }]);
      expect(outboxBefore).toMatchObject([{ status: "pending" }]);
      expect(eventsBefore).toEqual([]);
      expect(inputsBefore).toEqual([]);

      const deadlocksBefore = await deadlockCount(env, [actor, holder, peer]);
      const held = await holdTask(s.taskId);
      const removing = offboardRuntimeAssignee(peer.db, s);
      const removed = Promise.allSettled([removing]);
      const task = caller(actor, s);
      type MutationResult = Awaited<ReturnType<typeof task.detachChannel>>;
      let mutation: Promise<MutationResult> | undefined;
      let mutated: Promise<PromiseSettledResult<MutationResult>[]> | undefined;
      try {
        expect(await env.waitUntilBlocked(peer, { operation: removing })).toContain(holder.pid);
        mutation = task.detachChannel({ taskId: s.taskId, channelId });
        mutated = Promise.allSettled([mutation]);
        expect(await env.waitUntilBlocked(actor, { operation: mutation })).toContain(peer.pid);
      } finally {
        held.release();
        await Promise.all([held.settled, removed, mutated]);
      }

      await held.operation;
      await expect(removing).resolves.toEqual({ removed: true });
      await expect(mutation).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await deadlockCount(env, [actor, holder, peer])).toBe(deadlocksBefore);
      expect(await seed.db.select().from(members).where(eq(members.id, s.membershipId))).toEqual(
        [],
      );
      expect(await readChannels()).toEqual(channelsBefore);
      expect(await readOutbox()).toEqual(outboxBefore);
      expect(await readNoticeEvents()).toEqual(eventsBefore);
      expect(await readPendingNotices()).toEqual(inputsBefore);
    } finally {
      read.mockRestore();
    }
  });

  it("commits detach before offboarding when detach owns membership and removal owns the idle runtime", async () => {
    const { s, read, scope } = await fixture("idle");
    try {
      const { channelId } = await attachManualForgeChannel(seed.db, {
        ...scope,
        url: issueUrl(1),
      });
      const { runtimeId, wakeups } = await pinDedicatedCoordinator(s);
      vi.mocked(runInBackground).mockClear();
      const before = await deadlockCount(env, [actor, holder, peer]);
      const held = await holdTask(s.taskId);
      const detach = caller(actor, s).detachChannel({ taskId: s.taskId, channelId });
      const detached = Promise.allSettled([detach]);
      let remove: ReturnType<typeof offboardRuntimeAssignee> | undefined;
      let removed: Promise<PromiseSettledResult<Awaited<typeof remove>>[]> | undefined;
      try {
        expect(await env.waitUntilBlocked(actor, { operation: detach })).toContain(holder.pid);
        remove = offboardRuntimeAssignee(peer.db, s);
        removed = Promise.allSettled([remove]);
        expect(await env.waitUntilBlocked(peer, { operation: remove })).toContain(actor.pid);
        // The remover is parked at membership, with the runtime row already held FOR UPDATE.
        const probe = await seed.db
          .transaction((tx) =>
            tx
              .select({ id: runtimes.id })
              .from(runtimes)
              .where(eq(runtimes.id, runtimeId))
              .for("key share", { noWait: true }),
          )
          .catch((error: Error) => pgErrorInfo(error));
        expect(probe).toMatchObject({ code: "55P03" });
        expect(await wakeups()).toEqual([]);
      } finally {
        held.release();
        await Promise.all([held.settled, detached, removed]);
      }

      await held.operation;
      await expect(detach).resolves.toEqual({ ok: true });
      await expect(remove).resolves.toEqual({ removed: true });
      expect(await deadlockCount(env, [actor, holder, peer])).toBe(before);
      expect(
        await seed.db.select().from(taskChannels).where(eq(taskChannels.id, channelId)),
      ).toMatchObject([{ status: "closed", closedReason: "detached" }]);
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `channel-detached:${channelId}`)),
      ).toMatchObject([{ targetAgentId: s.coordinator.id, kind: "channel_attached_notice" }]);
      expect(await seed.db.select().from(runtimes).where(eq(runtimes.id, runtimeId))).toEqual([]);
      await scheduledWakeup()();
      expect(await wakeups()).toEqual([]);
    } finally {
      read.mockRestore();
    }
  });

  it("uses the committed notice for safety recovery even if its post-commit wakeup is lost", async () => {
    const { s, read, scope } = await fixture("unknown");
    try {
      const { channelId } = await attachManualForgeChannel(seed.db, {
        ...scope,
        url: issueUrl(1),
      });
      const { runtimeId, wakeups } = await pinDedicatedCoordinator(s);
      await checkRuntimeSafety(seed.db, runtimeId);
      expect(await wakeups()).toEqual([]);
      vi.mocked(runInBackground).mockClear();
      // The detach notice is the committed producer here.
      await caller(actor, s).detachChannel({ taskId: s.taskId, channelId });
      // The mock holds the poke, as if the producer exited just after COMMIT.
      const poke = scheduledWakeup();
      expect(await wakeups()).toEqual([]);
      await checkRuntimeSafety(seed.db, runtimeId);
      expect(await wakeups()).toMatchObject([{ seq: 1 }]);
      await poke();
      expect(await wakeups()).toMatchObject([{ seq: 2 }]);
    } finally {
      read.mockRestore();
    }
  });
});
