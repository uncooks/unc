import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  resolveTaskSnapshot,
  resolveValidationState,
  resolveSidebarContext,
} from "@/server/engine/task-views";
import { insertTaskEventRow } from "@/server/engine/events";
import {
  agents,
  events,
  projects,
  tasks,
  users,
  roles,
  validations,
  validationRounds,
} from "@/server/db/schema";
import { taskRouter } from "@/server/trpc/routers/task";
import { isTaskChatCaughtUp } from "@/lib/task-catchup";
import { clientTaskProjectionSchema } from "@/lib/task-client-projection";
import { recordPlanValidationUnavailable } from "@/server/engine/plan-validation";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { seedSlackTaskChannel, seedSlackIntegration } from "../helpers/slack";
import { writeEntityName } from "@/server/integrations/entity-names";

describe("task-snapshot-latest-event", () => {
  describe("resolveTaskSnapshot latestEventId (#7 catch-up target)", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    async function loadRows(projectId: string, taskId: string) {
      const project = (
        await db.select().from(projects).where(eq(projects.id, projectId)).limit(1)
      )[0];
      const trow = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      if (!project || !trow) throw new Error("scaffold rows missing");
      return { project, trow };
    }

    /** A row that survives BOTH modes. Concise keeps `comms` kinds only — the
     *  cases below assert a target is reachable, so what they seed as reachable
     *  must not itself be filtered. */
    async function insertEvent(taskId: string, id: string): Promise<void> {
      await db.insert(events).values({
        id,
        taskId,
        agentId: null,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "question", text: "x" },
      });
    }

    it("lists a historically queued setup task as backlog without queue metadata", async () => {
      const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });

      const now = new Date();
      const caller = taskRouter.createCaller({
        db,
        session: {
          session: {
            id: "backlog",
            userId: s.userId,
            token: "test",
            expiresAt: new Date(Date.now() + 86400000),
            createdAt: now,
            updatedAt: now,
            activeOrganizationId: s.accountId,
          },
          user: {
            id: s.userId,
            name: "Backlog",
            email: "backlog@test.local",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      });
      const listed = await caller.list({ projectId: s.projectId });
      expect(listed).toContainEqual(expect.objectContaining({ id: s.taskId, phase: "setup" }));
      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snapshot = await resolveTaskSnapshot(db, project, trow, s.userId);
      for (const field of ["queueId", "queuedAt", "queuePosition", "dormantReleasedAt"])
        expect(snapshot.task).not.toHaveProperty(field);
      expect(snapshot).not.toHaveProperty("queue");
      expect(snapshot).not.toHaveProperty("goalQueue");
      const [persisted] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(persisted?.autoStartRequestedAt).toBeNull();
    });

    it("keeps action-free state independent with a lifecycle baseline", async () => {
      const s = await scaffoldTask(db);
      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      // Lifecycle rows never reach `/ws/ui`, so a task that has only those has
      // nothing for the chat to stream toward.
      expect(snap.latestEventId).toBeNull();
      expect(snap.viewVersion).toBeGreaterThan(0);
      expect(snap.taskState).not.toHaveProperty("availableActions");
    });

    it("uses the snapshot-specific task projection without legacy status", async () => {
      const s = await scaffoldTask(db);
      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snap = await resolveTaskSnapshot(db, project, trow, s.userId);

      expect(clientTaskProjectionSchema.safeParse(snap.task).success).toBe(false);
      expect(Object.hasOwn(snap.task, "status")).toBe(false);
      expect(Object.hasOwn(snap.task, "finishedAt")).toBe(true);
      expect(
        clientTaskProjectionSchema.safeParse({ ...snap.task, status: "running" }).success,
      ).toBe(false);
      expect(
        clientTaskProjectionSchema.safeParse({ ...snap.task, finishedAt: new Date() }).success,
      ).toBe(false);
    });

    it("never targets the durable lifecycle baseline, even in verbose", async () => {
      const s = await scaffoldTask(db);
      const allEvents = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(allEvents.filter((event) => event.eventType === "TaskCreated").length).toBeGreaterThan(
        0,
      );

      const { project, trow } = await loadRows(s.projectId, s.taskId);
      await db
        .update(users)
        .set({ uiPrefs: { chatVerbose: true } })
        .where(eq(users.id, s.userId));
      // Verbose widens the verbosity filter, not this one: `uiEventWireFromRowOrNull`
      // withholds lifecycle rows from every client, so naming the newest one as the
      // target would leave the chat on "Syncing" forever.
      const beforeWireEvent = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(beforeWireEvent.latestEventId).toBeNull();

      const wireVisible = ulid(Date.now() + 60_000);
      await insertEvent(s.taskId, wireVisible);
      const afterWireEvent = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(afterWireEvent.latestEventId).toBe(wireVisible);
    });

    it("skips a newest unknown SystemInput kind even in verbose mode", async () => {
      const s = await scaffoldTask(db);
      await db
        .update(users)
        .set({ uiPrefs: { chatVerbose: true } })
        .where(eq(users.id, s.userId));
      const visible = ulid(Date.now() + 60_000);
      const hidden = ulid(Date.now() + 120_000);
      await insertEvent(s.taskId, visible);
      await db.insert(events).values({
        id: hidden,
        taskId: s.taskId,
        agentId: null,
        eventType: "SystemInput",
        source: "system",
        payload: { type: "SystemInput", kind: "unknown_persisted_input", text: "hidden" } as never,
      });
      const { project, trow } = await loadRows(s.projectId, s.taskId);
      expect((await resolveTaskSnapshot(db, project, trow, s.userId)).latestEventId).toBe(visible);
      await db.delete(events).where(eq(events.id, visible));
      expect((await resolveTaskSnapshot(db, project, trow, s.userId)).latestEventId).toBeNull();
    });

    it("equals the max event id for the task", async () => {
      const s = await scaffoldTask(db);
      // Ascending-seeded ulids → deterministic lexicographic order.
      const now = Date.now() + 60_000;
      const e1 = ulid(now);
      const e2 = ulid(now + 1);
      const e3 = ulid(now + 2);
      await insertEvent(s.taskId, e1);
      await insertEvent(s.taskId, e3);
      await insertEvent(s.taskId, e2);

      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(snap.latestEventId).toBe(e3);
    });

    it("never targets a trailing internal document journal row", async () => {
      const s = await scaffoldTask(db);
      const now = Date.now() + 60_000;
      const visible = ulid(now);
      const outcome = ulid(now + 1);
      await insertEvent(s.taskId, visible);
      await db.insert(events).values({
        id: outcome,
        taskId: s.taskId,
        agentId: null,
        eventType: "DocumentMutationOutcome",
        source: "agent",
        payload: {
          type: "DocumentMutationOutcome",
          commandId: "command-1",
          requestHash: "a".repeat(64),
          operation: "update",
          resultRef: "unc://p/document/1-2",
        },
      });

      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(snap.latestEventId).toBe(visible);
    });

    it("never targets a trailing personal-access-token row on the agent's own task", async () => {
      const s = await scaffoldTask(db, { withWorker: true });
      if (!s.worker) throw new Error("worker missing");
      await db.update(agents).set({ source: "client_mcp" }).where(eq(agents.id, s.worker.id));
      const now = Date.now() + 60_000;
      const visible = ulid(now);
      const patCall = ulid(now + 1);
      await insertEvent(s.taskId, visible);
      await db.insert(events).values({
        id: patCall,
        taskId: s.taskId,
        agentId: s.worker.id,
        eventType: "McpToolCall",
        source: "agent",
        payload: { type: "McpToolCall", tool: "list_tasks", args: "{}" },
      });

      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(snap.latestEventId).toBe(visible);
    });

    it("catches up after a channel input followed by a later UserChat", async () => {
      const s = await scaffoldTask(db);
      await updateTaskPolicy(db, s.taskId, { origin: "channel" });
      const inboundChat = await insertTaskEventRow(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        eventType: "SystemInput",
        source: "system",
        payload: {
          type: "SystemInput",
          kind: "assignment",
          senderUserId: s.userId,
          text: "Slack question",
        },
      });
      if (!inboundChat) throw new Error("Slack UserChat insert failed");
      const acceptedId = inboundChat.id;
      const laterUserChat = await insertTaskEventRow(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: s.userId, text: "unc UI reply" },
      });
      if (!acceptedId || !laterUserChat) throw new Error("event projection failed");

      expect(acceptedId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      expect(acceptedId < laterUserChat.id).toBe(true);
      const { project, trow } = await loadRows(s.projectId, s.taskId);
      const snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(snap.latestEventId).toBe(laterUserChat.id);
      expect(
        isTaskChatCaughtUp({
          snapshotPending: false,
          latestEventId: snap.latestEventId,
          latestReceivedEventId: laterUserChat.id,
          wsConnectionState: "open",
        }),
      ).toBe(true);
    });

    it("respects eventsVisibleAfterId (session floor)", async () => {
      const s = await scaffoldTask(db);
      const now = Date.now() + 60_000;
      const e1 = ulid(now);
      const e2 = ulid(now + 1);
      const e3 = ulid(now + 2);
      await insertEvent(s.taskId, e1);
      await insertEvent(s.taskId, e2);
      await insertEvent(s.taskId, e3);

      // Hide everything up to and including e2 → target becomes e3.
      await db.update(tasks).set({ eventsVisibleAfterId: e2 }).where(eq(tasks.id, s.taskId));
      let { project, trow } = await loadRows(s.projectId, s.taskId);
      let snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(snap.latestEventId).toBe(e3);

      // Hide everything → no visible events → null (immediately caught up).
      await db.update(tasks).set({ eventsVisibleAfterId: e3 }).where(eq(tasks.id, s.taskId));
      ({ project, trow } = await loadRows(s.projectId, s.taskId));
      snap = await resolveTaskSnapshot(db, project, trow, s.userId);
      expect(snap.latestEventId).toBeNull();
    });

    /**
     * The catch-up deadlock this filtering exists to avoid.
     *
     * `isTaskChatCaughtUp` waits until `latestReceivedEventId >= latestEventId`.
     * If `latestEventId` were an UNFILTERED max, a concise client whose newest
     * event is one the server is filtering out would never reach the target and
     * would sit on "Syncing" forever.
     */
    describe("concise viewers get a target they can actually reach", () => {
      async function setVerbose(userId: string, chatVerbose: boolean): Promise<void> {
        await db.update(users).set({ uiPrefs: { chatVerbose } }).where(eq(users.id, userId));
      }

      it("points a concise viewer at the newest VISIBLE event, not the newest row", async () => {
        const s = await scaffoldTask(db);
        const visible = ulid(Date.now() + 60_000);
        const noisy = ulid(Date.now() + 60_001);
        await insertEvent(s.taskId, visible);
        await db.insert(events).values({
          id: noisy,
          taskId: s.taskId,
          agentId: null,
          eventType: "ExternalMcpCall",
          source: "system",
          payload: {
            type: "ExternalMcpCall",
            server: "s",
            method: "m",
            status: "ok",
            latencyMs: 1,
          },
        });

        const { project, trow } = await loadRows(s.projectId, s.taskId);

        await setVerbose(s.userId, true);
        expect((await resolveTaskSnapshot(db, project, trow, s.userId)).latestEventId).toBe(noisy);

        await setVerbose(s.userId, false);
        const conciseTarget = (await resolveTaskSnapshot(db, project, trow, s.userId))
          .latestEventId;
        expect(conciseTarget).toBe(visible);

        // The concise client will only ever receive `visible`, so that must be
        // enough to satisfy the catch-up check.
        expect(
          isTaskChatCaughtUp({
            snapshotPending: false,
            latestEventId: conciseTarget,
            latestReceivedEventId: visible,
            wsConnectionState: "open",
          }),
        ).toBe(true);
      });

      it("is null when every event on the task is filtered out", async () => {
        const s = await scaffoldTask(db);
        const newest = ulid(Date.now() + 60_000);
        await db.insert(events).values({
          id: newest,
          taskId: s.taskId,
          agentId: null,
          eventType: "SystemInput",
          source: "system",
          payload: { type: "SystemInput", kind: "long_idle_workers_nudge", text: "nudge" },
        });

        await db.update(tasks).set({ eventsVisibleAfterId: newest }).where(eq(tasks.id, s.taskId));
        const { project, trow } = await loadRows(s.projectId, s.taskId);
        await setVerbose(s.userId, false);
        const snap = await resolveTaskSnapshot(db, project, trow, s.userId);
        expect(snap.latestEventId).toBeNull();
        expect(
          isTaskChatCaughtUp({
            snapshotPending: false,
            latestEventId: null,
            latestReceivedEventId: null,
            wsConnectionState: "open",
          }),
        ).toBe(true);
      });
    });
  });
});

describe("task-snapshot-plan-consistency", () => {
  describe("task snapshot exact plan projection", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    async function snapshot(approvalStatus: "pending" | "approved") {
      const scaffold = await scaffoldTask(db, {
        taskStatus: "planning",
        requirePlanApproval: true,
        withWorker: false,
      });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, {
        taskId: scaffold.taskId,
        planId,
        content: `exact ${approvalStatus} body`,
        approvalStatus,
      });
      const [project] = await db.select().from(projects).where(eq(projects.id, scaffold.projectId));
      const [task] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
      if (!project || !task) throw new Error("snapshot fixture rows missing");
      return {
        planId,
        snapshot: await resolveTaskSnapshot(db, project, task, scaffold.userId),
      };
    }

    it("omits mutable detail slices and action owners", async () => {
      const { snapshot: result } = await snapshot("pending");
      for (const heavyKey of [
        "plans",
        "pendingPlan",
        "previousPlan",
        "todos",
        "pendingUserQuestion",
        "currentResult",
        "winningAcceptedResult",
        "artifacts",
        "workflowList",
        "roles",
        "agents",
        "tokenUsage",
        "subagentUsage",
        "contextLength",
        "hasValidator",
        "validations",
        "validationOutlook",
        "resultReviewTarget",
        "runtime",
        "goalQueue",
        "goalChildExecution",
        "prEventStatuses",
        "slackChannelName",
      ]) {
        expect(result).not.toHaveProperty(heavyKey);
      }
      expect(result.taskState).not.toHaveProperty("availableActions");
      for (const movedTaskKey of [
        "brief",
        "content",
        "workflowId",
        "runtimeId",
        "requirePlanApproval",
        "runDevServer",
        "validationEffort",
        "goalChildValidationEffort",
        "baseBranch",
        "workerAgentOverrides",
        "eventsVisibleAfterId",
      ]) {
        expect(result.task).not.toHaveProperty(movedTaskKey);
      }
    });

    it("keeps the approved Plan body and release action out of the snapshot", async () => {
      const { snapshot: result } = await snapshot("approved");
      expect(result).not.toHaveProperty("plans");
      expect(result).not.toHaveProperty("pendingPlan");
      expect(result).not.toHaveProperty("previousPlan");
      expect(result.taskState).not.toHaveProperty("availableActions");
    });

    it("reviews code while a Result pass is queued or running, not once it is terminal", async () => {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("snapshot fixture row missing");
      const { resultId, attemptId } = await seedSubmittedResultV2(db, s.taskId);
      const roundId = ulid();
      const passId = ulid();
      await db.insert(validationRounds).values({
        id: roundId,
        projectId: s.projectId,
        taskId: s.taskId,
        targetKind: "result",
        resultId,
        attemptId,
      });
      await db.insert(validations).values({
        id: passId,
        projectId: s.projectId,
        taskId: s.taskId,
        number: 1,
        roundId,
        attemptId,
        kind: "result",
        status: "queued",
      });
      const reviewing = async (status: typeof validations.$inferSelect.status) => {
        await db.update(validations).set({ status }).where(eq(validations.id, passId));
        const view = await resolveValidationState(db, task);
        expect(view.validations).toMatchObject([{ id: passId, status }]);
        return view.codeReviewing;
      };
      expect(await reviewing("queued")).toBe(true);
      expect(await reviewing("running")).toBe(true);
      for (const terminal of ["completed", "errored", "cancelled", "unavailable"] as const) {
        expect(await reviewing(terminal)).toBe(false);
      }
    });

    // A task with no validator agent cannot lose a validation: its
    // ValidationUnavailable is the plan gate releasing the Plan to its user, and
    // the panel must not dress that up as a failure with a Retry that can never
    // dispatch.
    it("projects an unavailable Plan validation only when the task has a validator agent", async () => {
      async function unavailable(opts: { validator: boolean; taskNumber: number }) {
        const scaffold = await scaffoldTask(db, {
          taskStatus: "planning",
          requirePlanApproval: true,
          withWorker: opts.validator,
          taskNumber: opts.taskNumber,
          taskSlug: `task-${String(opts.taskNumber)}`,
        });
        if (opts.validator) {
          await db
            .update(roles)
            .set({ isValidator: true })
            .where(eq(roles.id, scaffold.workerRoleId));
        }
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: scaffold.taskId,
          planId,
          content: "exact pending body",
          approvalStatus: "pending",
        });
        await recordPlanValidationUnavailable(db, {
          taskId: scaffold.taskId,
          planId,
          validationId: null,
          commandId: `no-validator:${planId}`,
          reason: "No eligible validator is available for this Plan.",
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
        if (!task) throw new Error("snapshot fixture row missing");
        return {
          planId,
          validation: await resolveValidationState(db, task),
        };
      }

      const without = await unavailable({ validator: false, taskNumber: 1 });
      expect(without.validation.planValidationUnavailable).toBeNull();

      const withValidator = await unavailable({ validator: true, taskNumber: 2 });
      expect(withValidator.validation.planValidationUnavailable).toMatchObject({
        planId: withValidator.planId,
        validationId: null,
        reason: "No eligible validator is available for this Plan.",
      });
    });
  });
});

describe("task-snapshot-slack-channel", () => {
  // Task presentation resolves the Slack channel name from the accessible core origin.

  const CHANNEL = "C_ENG";
  const THREAD_TS = "1700000000.000100";

  describe("resolveSidebarContext slackChannelName", () => {
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let db: TestDb;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    async function sidebar(s: ScaffoldResult) {
      const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, s.projectId))
        .limit(1);
      const [trow] = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      if (!project || !trow) throw new Error("scaffold rows missing");
      return resolveSidebarContext(db, project, trow);
    }

    it("names the task's main channel, and follows a rename", async () => {
      const s = await scaffoldTask(db, { withWorker: false });
      const seeded = await seedSlackIntegration(db, s);

      await seedSlackTaskChannel(db, s, { channel: CHANNEL, ts: THREAD_TS });
      await writeEntityName(
        db,
        { accountIntegrationId: seeded.integration.id, kind: "channel", externalId: CHANNEL },
        "eng",
      );

      expect((await sidebar(s)).slackChannelName).toBe("eng");

      // The whole point of resolving here rather than at write time: the rows
      // already in this task's transcript start saying `#platform` too.
      await writeEntityName(
        db,
        { accountIntegrationId: seeded.integration.id, kind: "channel", externalId: CHANNEL },
        "platform",
      );
      expect((await sidebar(s)).slackChannelName).toBe("platform");
    });

    it("degrades to null on a cache miss rather than reaching for Slack", async () => {
      const s = await scaffoldTask(db, { withWorker: false });
      await seedSlackIntegration(db, s);

      await seedSlackTaskChannel(db, s, { channel: CHANNEL, ts: THREAD_TS });

      // Nothing cached: the renderer falls back to "the thread", which is what it
      // printed before any of this existed.
      expect((await sidebar(s)).slackChannelName).toBeNull();
    });

    it("costs nothing for a task with no Slack binding", async () => {
      const s = await scaffoldTask(db, { withWorker: false });
      expect((await sidebar(s)).slackChannelName).toBeNull();
    });

    it("has no name for a DM-rooted task, which never wanted one", async () => {
      // A `dm` row says "sent a Slack DM · with Joe". A channel name would be
      // both absent and meaningless there.
      const s = await scaffoldTask(db, { withWorker: false });
      await seedSlackIntegration(db, s);

      await seedSlackTaskChannel(db, s, {
        channel: "D_PERSON",
        ts: THREAD_TS,
        ownerUserId: s.userId,
      });
      expect((await sidebar(s)).slackChannelName).toBeNull();
    });

    it("never reads a name cached under a different workspace for the same channel id", async () => {
      // A project may hold bindings to TWO Slack installations, and channel ids
      // are unique per workspace, not globally. Resolving by `projectId` would
      // make this task print the other company's channel name.
      const s = await scaffoldTask(db, { withWorker: false });
      const ours = await seedSlackIntegration(db, s, {
        integration: { externalWorkspaceId: "T_OURS" },
      });

      // A second installation, bound to the same project, that happens to have a
      // channel with the same id.
      const theirs = await seedSlackIntegration(db, s, {
        integration: { externalWorkspaceId: "T_THEIRS" },
      });
      await writeEntityName(
        db,
        { accountIntegrationId: theirs.integration.id, kind: "channel", externalId: CHANNEL },
        "their-secret-channel",
      );

      await seedSlackTaskChannel(db, s, {
        channel: CHANNEL,
        ts: THREAD_TS,
        bindingId: ours.binding.id,
      });

      // Nothing cached for OUR installation, so nothing to say — never theirs.
      expect((await sidebar(s)).slackChannelName).toBeNull();

      await writeEntityName(
        db,
        { accountIntegrationId: ours.integration.id, kind: "channel", externalId: CHANNEL },
        "eng",
      );
      expect((await sidebar(s)).slackChannelName).toBe("eng");
    });
  });
});
