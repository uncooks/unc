import type { AppDb } from "@/server/db/client";
import { drainDueJob } from "../helpers/drain-due-job";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { formatPlanRevisionRef, formatTaskRef } from "@/lib/unc-ref";
import { describe, expect, it, beforeEach } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  pollGuardrailEpisodes,
  runtimes,
  taskPlanCycleClaims,
  tasks,
  todos,
} from "@/server/db/schema";
import type { PollEpisodeActions } from "@/server/db/json-types";
import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import {
  endTaskPollGuardrailEpisodes,
  POLL_GUARDRAIL_LEASE_MS,
  sweepPollGuardrailInterrupts,
} from "@/server/engine/poll-guardrails";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { updateProjectPollGuardrailSettings } from "@/server/engine/project-guardrails";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  observePersistedPollEpisode,
  POLL_LOOP_THRESHOLD,
  POLL_LOOP_MESSAGE,
} from "@/server/mcp/poll-loop";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { mcpTaskState, scaffoldTask } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import type { TestDb } from "../helpers/db";

beforeEach(() => {
  process.env.VITEST = "true";
});

async function insertPollEpisode(
  db: TestDb,
  args: {
    id?: string;
    taskId: string;
    agentId: number;
    actions?: PollEpisodeActions;
    interruptDueAt?: Date | null;
    endedAt?: Date | null;
    endReason?: "settings_changed" | "interrupt_terminal" | "task_ended";
    turnIncarnationId?: string;
    turnEpoch?: number;
    sessionId?: string | null;
  },
): Promise<string> {
  const id = args.id ?? ulid();
  const at = args.endedAt ?? new Date("2026-01-01T00:00:00.000Z");
  await db.insert(pollGuardrailEpisodes).values({
    id,
    taskId: args.taskId,
    agentId: args.agentId,
    audience: "coordinator",
    waitingReason: "question",
    sessionId: args.sessionId ?? "session",
    turnIncarnationId: args.turnIncarnationId ?? "incarnation",
    turnEpoch: args.turnEpoch ?? 1,
    settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
    firstPollAt: at,
    lastPollAt: at,
    consecutivePolls: 8,
    actions: args.actions ?? {},
    interruptDueAt: args.interruptDueAt ?? null,
    endedAt: args.endedAt ?? null,
    retentionDueAt: args.endedAt ? new Date(args.endedAt.getTime() + 30 * 86_400_000) : null,
    endReason: args.endedAt ? (args.endReason ?? "interrupt_terminal") : null,
  });
  return id;
}

const retentionBatchLimit = 500;
async function runPollHistoryRetention(db: AppDb, now?: Date): Promise<void> {
  const result = await drainDueJob(db, "poll-guardrail-history-retention", now, {
    limit: retentionBatchLimit,
    maxBatches: 1,
  });
  expect(result.failed).toBe(0);
}

describe("persisted poll guardrail episodes", () => {
  it("atomically nudges at 6, schedules at 8, and skips interrupt for pending input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 31,
        taskSlug: "task-31",
        coordinatorState: "working",
      });
      await openQuestion(db, s);
      const incarnation = crypto.randomUUID();
      const runtimeId = `poll-runtime-${crypto.randomUUID()}`;
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: s.accountId,
        name: "poll runtime",
        apiKeyHash: "hash",
        status: "connected",
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: 123,
          sessionId: "poll-session",
          turnIncarnationId: incarnation,
          turnEpoch: 3,
        })
        .where(eq(agents.id, s.coordinator.id));
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, 31),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };

      for (let poll = 1; poll <= 8; poll += 1) {
        const observed = await observePersistedPollEpisode(db, session, "read", {
          ref: session.taskWire,
        });
        expect(observed.handled).toBe(true);
        expect(observed.nudge).toBe(poll >= 6 ? POLL_LOOP_MESSAGE : null);
      }
      let [episode] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episode).toMatchObject({
        consecutivePolls: 8,
        audience: "coordinator",
        waitingReason: "question",
        turnIncarnationId: incarnation,
        turnEpoch: 3,
      });
      expect(episode?.settingsSnapshot).toMatchObject({
        nudgeThreshold: 6,
        interruptThreshold: 8,
        windowMs: 60_000,
        interruptDelayMs: 500,
      });
      expect(episode?.actions.nudge?.status).toBe("returned");
      expect(episode?.actions.interrupt?.status).toBe("pending");
      expect(episode?.interruptDueAt).not.toBeNull();

      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "answer ready",
        kind: "review_notice",
      });
      const dispatched = await sweepPollGuardrailInterrupts(db, {
        now: new Date((episode?.interruptDueAt?.getTime() ?? Date.now()) + 1),
      });
      expect(dispatched).toBe(1);
      [episode] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episode?.endReason).toBe("interrupt_terminal");
      expect(episode?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "pending_input",
        pendingInputCount: 1,
        claimAttempts: 1,
      });

      await runPollHistoryRetention(
        db,
        new Date((episode?.endedAt?.getTime() ?? Date.now()) + 31 * 86_400_000),
      );
      expect(await db.select().from(pollGuardrailEpisodes)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("accumulates across a sleep-paced cadence that outlives the window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 33,
        taskSlug: "task-33",
        coordinatorState: "working",
      });
      await openQuestion(db, s);
      const runtimeId = `poll-runtime-${crypto.randomUUID()}`;
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: s.accountId,
        name: "poll runtime",
        apiKeyHash: "hash",
        status: "connected",
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: 321,
          sessionId: "poll-session",
          turnIncarnationId: crypto.randomUUID(),
          turnEpoch: 2,
        })
        .where(eq(agents.id, s.coordinator.id));
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, 33),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };

      // Reproduces a polling coordinator: `get_todo` → `sleep 30` → repeat. Each
      // gap (35s) sits under the 60s window, but the episode's total age passes it
      // from the third poll on. The counter must track the uninterrupted episode.
      const cadenceMs = 35_000;
      for (let poll = 1; poll <= 8; poll += 1) {
        if (poll > 1) {
          const now = Date.now();
          await db
            .update(pollGuardrailEpisodes)
            .set({
              firstPollAt: new Date(now - cadenceMs * (poll - 1)),
              lastPollAt: new Date(now - cadenceMs),
            })
            .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
        }
        const observed = await observePersistedPollEpisode(db, session, "get_todo", {});
        expect(observed.handled).toBe(true);
        expect(observed.nudge).toBe(poll >= 6 ? POLL_LOOP_MESSAGE : null);
      }

      const episodes = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episodes).toHaveLength(1);
      const [episode] = episodes;
      expect(episode).toMatchObject({ consecutivePolls: 8, endedAt: null, endReason: null });
      expect(episode?.actions.nudge?.status).toBe("returned");
      expect(episode?.actions.interrupt?.status).toBe("pending");
      expect(episode?.interruptDueAt).not.toBeNull();
      // The surviving episode is older than the window — proof the window is a gap
      // between polls, not a cap on how long a run may last.
      const age = Date.now() - (episode?.firstPollAt.getTime() ?? Date.now());
      expect(age).toBeGreaterThan(DEFAULT_POLL_GUARDRAIL_SETTINGS.windowMs);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("starts a fresh episode after a quiet gap longer than the window", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 34,
        taskSlug: "task-34",
        coordinatorState: "working",
      });
      await openQuestion(db, s);
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID(), turnEpoch: 1 })
        .where(eq(agents.id, s.coordinator.id));
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, 34),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };

      await observePersistedPollEpisode(db, session, "get_todo", {});
      const quiet = new Date(Date.now() - DEFAULT_POLL_GUARDRAIL_SETTINGS.windowMs * 2);
      await db
        .update(pollGuardrailEpisodes)
        .set({ firstPollAt: quiet, lastPollAt: quiet })
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      await observePersistedPollEpisode(db, session, "get_todo", {});

      const episodes = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episodes).toHaveLength(2);
      const ended = episodes.find((row) => row.endedAt !== null);
      const fresh = episodes.find((row) => row.endedAt === null);
      expect(ended?.endReason).toBe("window_expired");
      expect(fresh).toMatchObject({ consecutivePolls: 1, actions: {} });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a current-task read as a poll and a cross-task read as productive", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 35,
        taskSlug: "task-35",
        coordinatorState: "working",
      });
      await openQuestion(db, s);
      const siblingWire = await insertSiblingTask(db, s, 36, "task-36");
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID(), turnEpoch: 1 })
        .where(eq(agents.id, s.coordinator.id));
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, 35),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };

      for (let poll = 1; poll <= 3; poll += 1) {
        await observePersistedPollEpisode(db, session, "read", { ref: session.taskWire });
      }
      let [episode] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episode).toMatchObject({ consecutivePolls: 3, endedAt: null });

      await observePersistedPollEpisode(db, session, "read", { ref: siblingWire });
      [episode] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episode?.endReason).toBe("productive_call");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["validation/1", "validation/1/1"])(
    "treats read %s as productive validation content",
    async (refPath) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
        await openQuestion(db, s);
        await db
          .update(agents)
          .set({ turnIncarnationId: crypto.randomUUID(), turnEpoch: 1 })
          .where(eq(agents.id, s.coordinator.id));
        const session = {
          agentId: s.coordinator.id,
          taskId: s.taskId,
          taskWire: formatTaskRef(s.projectSlug, s.taskNumber),
          projectId: s.projectId,
          role: "coordinator" as const,
          taskKind: "regular" as const,
          requirePlanApproval: false,
          taskState: mcpTaskState("running"),
          validationEffort: "off" as const,
        };

        for (let poll = 0; poll < POLL_LOOP_THRESHOLD - 1; poll += 1) {
          await observePersistedPollEpisode(db, session, "read", { ref: session.taskWire });
        }
        await expect(
          observePersistedPollEpisode(db, session, "read", {
            ref: `unc://${s.projectSlug}/${refPath}`,
          }),
        ).resolves.toEqual({ handled: true, nudge: null });

        const [episode] = await db
          .select()
          .from(pollGuardrailEpisodes)
          .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
        expect(episode).toMatchObject({
          consecutivePolls: POLL_LOOP_THRESHOLD - 1,
          endReason: "productive_call",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("gates only the coordinator on plan approval and plan validation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold has no worker");
      const validating = {
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, s.taskNumber),
        projectId: s.projectId,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: { ...mcpTaskState("planning"), planGate: "validating" as const },
        validationEffort: "light" as const,
      };
      const awaitingUser = {
        ...validating,
        requirePlanApproval: true,
        taskState: { ...mcpTaskState("planning"), planGate: "awaiting_user" as const },
        validationEffort: "off" as const,
      };
      const poll = (session: Parameters<typeof observePersistedPollEpisode>[1]) =>
        observePersistedPollEpisode(db, session, "read", { ref: session.taskWire });
      const activeEpisode = async (agentId: number) =>
        (
          await db
            .select()
            .from(pollGuardrailEpisodes)
            .where(
              and(
                eq(pollGuardrailEpisodes.agentId, agentId),
                isNull(pollGuardrailEpisodes.endedAt),
              ),
            )
        )[0];

      // A worker doing its todos and a validator running the round are not
      // waiting on either task-state gate.
      for (const session of [
        { ...validating, agentId: worker.id, role: "worker" as const, isValidator: false },
        { ...validating, agentId: worker.id, role: "worker" as const, isValidator: true },
        { ...awaitingUser, agentId: worker.id, role: "worker" as const, isValidator: false },
      ]) {
        for (let n = 1; n <= 8; n += 1) {
          await expect(poll(session)).resolves.toEqual({ handled: true, nudge: null });
        }
      }
      expect(
        await db
          .select()
          .from(pollGuardrailEpisodes)
          .where(eq(pollGuardrailEpisodes.agentId, worker.id)),
      ).toEqual([]);

      // The coordinator still waits on both.
      for (const [state, waitingReason] of [
        [validating, "validation_gate"],
        [awaitingUser, "plan_approval"],
      ] as const) {
        const session = { ...state, agentId: s.coordinator.id, role: "coordinator" as const };
        for (let n = 1; n <= POLL_LOOP_THRESHOLD; n += 1) {
          expect((await poll(session)).nudge).toBe(
            n >= POLL_LOOP_THRESHOLD ? POLL_LOOP_MESSAGE : null,
          );
        }
        expect(await activeEpisode(s.coordinator.id)).toMatchObject({
          waitingReason,
          consecutivePolls: POLL_LOOP_THRESHOLD,
        });
        await observePersistedPollEpisode(db, session, "create_todo", {});
      }

      // A worker's own open question still gates it during validation.
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "which ledger owns retries?",
        kind: "question",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        createdByAgentId: worker.id,
        completed: false,
      });
      const asking = { ...validating, agentId: worker.id, role: "worker" as const };
      for (let n = 1; n <= POLL_LOOP_THRESHOLD; n += 1) {
        expect((await poll(asking)).nudge).toBe(
          n >= POLL_LOOP_THRESHOLD ? POLL_LOOP_MESSAGE : null,
        );
      }
      expect(await activeEpisode(worker.id)).toMatchObject({
        audience: "worker",
        waitingReason: "question",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("ends an active episode on a productive tool call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      await openQuestion(db, s);
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID(), turnEpoch: 1 })
        .where(eq(agents.id, s.coordinator.id));
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, s.taskNumber),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };
      await observePersistedPollEpisode(db, session, "read", { ref: session.taskWire });
      await observePersistedPollEpisode(db, session, "create_todo", {});
      const [episode] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(episode?.endReason).toBe("productive_call");
      expect(episode?.endedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("records identity_missing terminally at the interrupt threshold", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      await openQuestion(db, s);
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, s.taskNumber),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };

      for (let poll = 0; poll < 8; poll += 1) {
        await observePersistedPollEpisode(db, session, "read", { ref: session.taskWire });
      }
      const [episode] = await db.select().from(pollGuardrailEpisodes);
      expect(episode).toMatchObject({
        endReason: "interrupt_terminal",
        interruptDueAt: null,
      });
      expect(episode?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "identity_missing",
        claimAttempts: 0,
      });
      const endedAt = episode?.endedAt?.getTime() ?? Number.NaN;
      expect(episode?.retentionDueAt?.getTime()).toBe(endedAt + 30 * 86_400_000);
      await runPollHistoryRetention(db, new Date(endedAt + 31 * 86_400_000));
      expect(await db.select().from(pollGuardrailEpisodes)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reclaims an expired claim but terminalizes expired dispatching without retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      const worker = s.worker;
      if (!worker) throw new Error("expected worker");
      const expired = new Date("2026-01-01T00:00:00.000Z");
      const due = new Date(expired.getTime() - POLL_GUARDRAIL_LEASE_MS);
      const requestedAt = due.toISOString();
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "claimed",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 1,
            claimToken: "old-claim",
            claimedAt: requestedAt,
            claimExpiresAt: due.toISOString(),
          },
        },
      });
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: worker.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "dispatching",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 1,
            claimToken: "sent-claim",
            claimedAt: requestedAt,
            claimExpiresAt: due.toISOString(),
            dispatchStartedAt: requestedAt,
          },
        },
      });

      expect(await sweepPollGuardrailInterrupts(db, { now: expired, max: 2 })).toBe(2);
      const rows = await db.select().from(pollGuardrailEpisodes);
      const reclaimed = rows.find((row) => row.agentId === s.coordinator.id);
      const unconfirmed = rows.find((row) => row.agentId === worker.id);
      expect(reclaimed?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "identity_missing",
        claimAttempts: 2,
      });
      expect(unconfirmed?.actions.interrupt).toMatchObject({
        status: "unconfirmed",
        outcome: "confirmation_timeout",
        claimAttempts: 1,
        claimToken: "sent-claim",
      });
      expect(unconfirmed?.interruptDueAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips a due interrupt when the provider session no longer matches", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      const incarnation = crypto.randomUUID();
      const due = new Date("2026-01-01T00:00:00.000Z");
      const runtimeId = `poll-runtime-${crypto.randomUUID()}`;
      await db.insert(runtimes).values({
        id: runtimeId,
        accountId: s.accountId,
        name: "poll runtime",
        apiKeyHash: "hash",
        status: "connected",
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          pid: 123,
          sessionId: "replacement-session",
          turnIncarnationId: incarnation,
          turnEpoch: 3,
        })
        .where(eq(agents.id, s.coordinator.id));
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        sessionId: "snapshotted-session",
        turnIncarnationId: incarnation,
        turnEpoch: 3,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "pending",
            requestedAt: due.toISOString(),
            triggerEventId: null,
            runLength: 8,
            runtimeId,
            pid: 123,
            claimAttempts: 0,
          },
        },
      });

      expect(await sweepPollGuardrailInterrupts(db, { now: due })).toBe(1);
      const [episode] = await db.select().from(pollGuardrailEpisodes);
      expect(episode).toMatchObject({
        endReason: "interrupt_terminal",
        interruptDueAt: null,
      });
      expect(episode?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "identity_missing",
        claimAttempts: 1,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets input and settings cancel pending work but never rewrite dispatching", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      const worker = s.worker;
      if (!worker) throw new Error("expected worker");
      const due = new Date("2026-08-12T00:00:00.000Z");
      const requestedAt = due.toISOString();
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "pending",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 0,
          },
        },
      });
      await deliverOrQueueToAgent(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "answer ready",
        interruptAfterInput: false,
        kind: "question_answered",
      });
      let [pending] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      expect(pending).toMatchObject({ endReason: "pending_input", interruptDueAt: null });
      expect(pending?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "episode_resolved",
      });

      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "claimed",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 1,
            claimToken: "claimed-before-settings",
            claimedAt: requestedAt,
            claimExpiresAt: new Date(due.getTime() + POLL_GUARDRAIL_LEASE_MS).toISOString(),
          },
        },
      });

      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: worker.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "dispatching",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 1,
            claimToken: "in-flight",
            claimedAt: requestedAt,
            claimExpiresAt: new Date(due.getTime() + POLL_GUARDRAIL_LEASE_MS).toISOString(),
            dispatchStartedAt: requestedAt,
          },
        },
      });
      await db.transaction(async (tx) =>
        updateProjectPollGuardrailSettings(tx, {
          projectId: s.projectId,
          input: {
            mode: "nudge",
            audiences: ["coordinator"],
            windowMs: 60_000,
            nudgeThreshold: 6,
            interruptThreshold: 8,
            interruptDelayMs: 500,
          },
        }),
      );
      const coordinatorRows = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, s.coordinator.id));
      const claimed = coordinatorRows.find(
        (row) => row.actions.interrupt?.claimToken === "claimed-before-settings",
      );
      expect(claimed).toMatchObject({ endReason: "settings_changed", interruptDueAt: null });
      expect(claimed?.retentionDueAt?.getTime()).toBe(
        (claimed?.endedAt?.getTime() ?? Number.NaN) + 30 * 86_400_000,
      );
      expect(claimed?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "settings_changed",
      });
      [pending] = await db
        .select()
        .from(pollGuardrailEpisodes)
        .where(eq(pollGuardrailEpisodes.agentId, worker.id));
      expect(pending?.endedAt).toBeNull();
      expect(pending?.interruptDueAt).toEqual(due);
      expect(pending?.actions.interrupt).toMatchObject({
        status: "dispatching",
        claimToken: "in-flight",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("atomically ends an episode when correlated input consumption removes its row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, coordinatorState: "working" });
      const incarnation = crypto.randomUUID();
      const deliveryAttemptId = crypto.randomUUID();
      const due = new Date("2026-08-12T00:00:00.000Z");
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnation })
        .where(eq(agents.id, s.coordinator.id));
      const [identity] = await db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      if (!identity) throw new Error("coordinator identity missing");
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        turnIncarnationId: incarnation,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "pending",
            requestedAt: due.toISOString(),
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 0,
          },
        },
      });
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "findings ready",
        kind: "review_notice",
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: incarnation,
      });

      await expect(
        consumeDeliveredInput(db, {
          agentId: s.coordinator.id,
          executionGeneration: identity.executionGeneration,
          spawnIncarnationId: incarnation,
          deliveryAttemptId,
        }),
      ).resolves.toBe(true);

      expect(await db.select().from(pendingAgentInputs)).toHaveLength(0);
      const [episode] = await db.select().from(pollGuardrailEpisodes);
      expect(episode).toMatchObject({ endReason: "pending_input", interruptDueAt: null });
      expect(episode?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "episode_resolved",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolves gate and task resets before dispatch while preserving in-flight work", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const worker = s.worker;
      if (!worker) throw new Error("expected worker");
      const due = new Date("2026-08-12T00:00:00.000Z");
      const requestedAt = due.toISOString();
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "claimed",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 1,
            claimToken: "gate-claim",
            claimedAt: requestedAt,
            claimExpiresAt: new Date(due.getTime() + POLL_GUARDRAIL_LEASE_MS).toISOString(),
          },
        },
      });
      await insertPollEpisode(db, {
        taskId: s.taskId,
        agentId: worker.id,
        interruptDueAt: due,
        actions: {
          interrupt: {
            version: 1,
            status: "dispatching",
            requestedAt,
            triggerEventId: null,
            runLength: 8,
            runtimeId: null,
            pid: null,
            claimAttempts: 1,
            claimToken: "task-in-flight",
            claimedAt: requestedAt,
            claimExpiresAt: new Date(due.getTime() + POLL_GUARDRAIL_LEASE_MS).toISOString(),
            dispatchStartedAt: requestedAt,
          },
        },
      });

      await resetCounterForUserAction(db, s.coordinator.id);
      await endTaskPollGuardrailEpisodes(db, s.taskId);
      const rows = await db.select().from(pollGuardrailEpisodes);
      const reset = rows.find((row) => row.agentId === s.coordinator.id);
      const inFlight = rows.find((row) => row.agentId === worker.id);
      expect(reset).toMatchObject({ endReason: "reset", interruptDueAt: null });
      expect(reset?.actions.interrupt).toMatchObject({
        status: "skipped",
        outcome: "episode_resolved",
      });
      expect(inFlight?.endedAt).toBeNull();
      expect(inFlight?.actions.interrupt).toMatchObject({
        status: "dispatching",
        claimToken: "task-in-flight",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("caps retention at 500 and protects active or nonterminal-action rows", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const worker = s.worker;
      if (!worker) throw new Error("expected worker");
      const old = new Date("2025-01-01T00:00:00.000Z");
      const terminalRows = Array.from({ length: retentionBatchLimit + 1 }, () => ({
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        audience: "coordinator" as const,
        waitingReason: "question" as const,
        sessionId: "session",
        turnIncarnationId: "incarnation",
        turnEpoch: 1,
        settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
        firstPollAt: old,
        lastPollAt: old,
        consecutivePolls: 8,
        actions: {},
        endedAt: old,
        retentionDueAt: new Date(old.getTime() + 30 * 86_400_000),
        endReason: "interrupt_terminal" as const,
      }));
      for (let offset = 0; offset < terminalRows.length; offset += 100) {
        await db.insert(pollGuardrailEpisodes).values(terminalRows.slice(offset, offset + 100));
      }
      await insertPollEpisode(db, { taskId: s.taskId, agentId: s.coordinator.id });
      // These deadlines precede every terminal row's deadline, even in a full batch.
      const protectedEndedAt = new Date("2024-12-01T00:00:00.000Z");
      const protectedIds: string[] = [];
      for (const status of ["claimed", "dispatching"] as const) {
        const id = await insertPollEpisode(db, {
          taskId: s.taskId,
          agentId: worker.id,
          endedAt: protectedEndedAt,
          endReason: "settings_changed",
          interruptDueAt: old,
          actions: {
            interrupt: {
              version: 1,
              status,
              requestedAt: old.toISOString(),
              triggerEventId: null,
              runLength: 8,
              runtimeId: null,
              pid: null,
              claimAttempts: 1,
              claimToken: status,
              claimedAt: old.toISOString(),
              claimExpiresAt: old.toISOString(),
              ...(status === "dispatching" ? { dispatchStartedAt: old.toISOString() } : {}),
            },
          },
        });
        protectedIds.push(id);
      }

      await runPollHistoryRetention(db, new Date("2026-08-12T00:00:00.000Z"));
      const rows = await db.select().from(pollGuardrailEpisodes);
      expect(rows).toHaveLength(4);
      expect(rows.filter((row) => row.endedAt === null)).toHaveLength(1);
      expect(rows.filter((row) => protectedIds.includes(row.id))).toMatchObject([
        { retentionDueAt: new Date("2024-12-31T00:00:00.000Z"), retentionClaimToken: null },
        { retentionDueAt: new Date("2024-12-31T00:00:00.000Z"), retentionClaimToken: null },
      ]);
      expect(
        rows
          .map((row) => row.actions.interrupt?.status)
          .filter(Boolean)
          .sort(),
      ).toEqual(["claimed", "dispatching"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/** Insert an open (uncompleted) `ask_agent` question from coord → worker. */
async function openQuestion(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
): Promise<void> {
  const worker = s.worker;
  if (!worker) throw new Error("openQuestion: scaffold has no worker");
  await db.insert(todos).values({
    id: ulid(),
    taskId: s.taskId,
    seq: 1,
    content: "explore the runtime",
    kind: "question",
    targetType: "agent",
    targetAgentId: worker.id,
    createdByAgentId: s.coordinator.id,
    completed: false,
  });
}

/** Insert a second regular task into the same project/workflow; returns its wire id. */
async function insertSiblingTask(
  db: TestDb,
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  number: number,
  slug: string,
  status: "planning" | "running" = "running",
): Promise<string> {
  const taskId = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId: s.projectId,
      number,
      workflowId: s.workflowId,
      slug,
      title: "sibling",
      content: "sibling",
      requirePlanApproval: false,
      createdBy: s.userId,

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:poll-loop:sibling:${taskId}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: s.projectId },
  });
  await installLegacyTaskStatusPreset(db, taskId, status);
  return formatTaskRef(s.projectSlug, number);
}

describe("read poll classification", () => {
  it("polls the current Plan revision and treats a sibling Plan revision as productive", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 51,
        taskStatus: "planning",
      });
      await openQuestion(db, s);
      await installExactCurrentPlanSnapshot(db, {
        taskId: s.taskId,
        planId: ulid(),
        content: "current plan",
        approvalStatus: "pending",
      });
      await insertSiblingTask(db, s, 52, "task-52", "planning");
      const [sibling] = await db.select().from(tasks).where(eq(tasks.number, 52));
      if (!sibling) throw new Error("sibling task missing");
      await installExactCurrentPlanSnapshot(db, {
        taskId: sibling.id,
        planId: ulid(),
        content: "sibling plan",
        approvalStatus: "pending",
      });
      const [currentClaim] = await db
        .select()
        .from(taskPlanCycleClaims)
        .where(eq(taskPlanCycleClaims.taskId, s.taskId));
      const [siblingClaim] = await db
        .select()
        .from(taskPlanCycleClaims)
        .where(eq(taskPlanCycleClaims.taskId, sibling.id));
      if (!currentClaim || !siblingClaim) throw new Error("plan claims missing");
      await db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID(), turnEpoch: 1 })
        .where(eq(agents.id, s.coordinator.id));
      const session = {
        agentId: s.coordinator.id,
        taskId: s.taskId,
        taskWire: formatTaskRef(s.projectSlug, s.taskNumber),
        projectId: s.projectId,
        role: "coordinator" as const,
        taskKind: "regular" as const,
        requirePlanApproval: false,
        taskState: mcpTaskState("running"),
        validationEffort: "off" as const,
      };

      await observePersistedPollEpisode(db, session, "read", {
        ref: formatPlanRevisionRef(s.projectSlug, currentClaim.number, 1),
      });
      let [episode] = await db.select().from(pollGuardrailEpisodes);
      expect(episode).toMatchObject({ consecutivePolls: 1, endedAt: null });

      await observePersistedPollEpisode(db, session, "read", {
        ref: formatPlanRevisionRef(s.projectSlug, siblingClaim.number, 1),
      });
      [episode] = await db.select().from(pollGuardrailEpisodes);
      expect(episode?.endReason).toBe("productive_call");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
