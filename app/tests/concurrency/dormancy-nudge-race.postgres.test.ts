import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { sessionAuthority } from "@/server/runtime/session-authority";
/**
 * The dormancy dream claim and the pre-rest reminder receipt
 * both take the task row first. Whichever commits first wins: a recorded
 * reminder makes the claim refuse (queued input), and a claimed dream makes the
 * receipt refuse (`dreamingRequestedAt`). The once-per-task review is never
 * spent with the reminder queued behind it.
 */
import { eq } from "drizzle-orm";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { agents, artifacts, events, runtimes, tasks } from "@/server/db/schema";
import { initiateDormancyDream } from "@/server/engine/dormancy";
import { maybeFireLongIdleWorkersNudge } from "@/server/engine/long-idle-workers";
import { maybeFireUnsubmittedResultNudge } from "@/server/engine/unsubmitted-result-nudge";
import { dreamDormancyDeps } from "../helpers/dream-review";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import {
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import type { AppDb } from "@/server/db/client";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

/** A live idle coordinator inside a rest cycle, with a reminder subject for its policy. */
async function seedRestingCoordinator(db: AppDb, kind: "regular" | "collab") {
  const fixture = await scaffoldTask(db, {
    withWorker: kind === "collab",
    workerState: "idle",
    coordinatorState: "idle",
    withoutLifecycle: true,
  });
  await updateTaskPolicy(db, fixture.taskId, { kind });
  const runtime = await createTestRuntime(db, { accountId: fixture.accountId });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  await setRuntimeStateStream(db, runtime.runtimeId, { epoch: TEST_STREAM_EPOCH });
  await connectTestRuntime(db, runtime.runtimeId);
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, fixture.taskId));
  await db
    .update(agents)
    .set({ runtimeId: runtime.runtimeId, pid: 4400, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.id, fixture.coordinator.id));
  await seedAgentLifecycleProjection(db, fixture.coordinator.id);
  await db.insert(events).values({
    id: ulid(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    eventType: "AgentStateChanged",
    source: "runtime",
    payload: {
      type: "AgentStateChanged",
      agentId: String(fixture.coordinator.id),
      state: { newState: "idle" },
    },
  });
  if (fixture.worker) {
    const worker = fixture.worker;
    const since = new Date(Date.now() - 12 * 60_000);
    await db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, pid: 4401, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, worker.id));
    await seedAgentLifecycleProjection(db, worker.id);
    await db.insert(events).values({
      id: ulid(since.getTime()),
      taskId: fixture.taskId,
      agentId: worker.id,
      eventType: "AgentStateChanged",
      source: "runtime",
      createdAt: since,
      payload: {
        type: "AgentStateChanged",
        agentId: String(worker.id),
        state: { newState: "idle" },
      },
    });
  }
  const [owner] = await db
    .select({ branchName: agents.branchName })
    .from(agents)
    .where(eq(agents.id, fixture.coordinator.id));
  if (!owner) throw new Error("missing coordinator");
  await db.insert(artifacts).values({
    seq: 1,
    id: ulid(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "work",
    refData: { branch: owner.branchName, sha: "a".repeat(40), message: "work" },
  });
  const anchor = new Date();
  await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, fixture.taskId));
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
  const [dreamer] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, fixture.worker?.id ?? fixture.coordinator.id));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
  if (!coordinator || !dreamer || !task) throw new Error("missing fixture rows");
  return { taskId: fixture.taskId, coordinator, dreamer, task, anchor };
}

beforeEach(() => {
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(connection.authorityForRuntime).mockImplementation((id) =>
    sessionAuthority(id, TEST_CONNECTION_ID, 0),
  );
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);
});

describePostgres("dormancy dream claim vs pre-rest reminder receipt", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let blocker: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "dormancy_nudge", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    first = await env.session("first");
    second = await env.session("second");
    blocker = await env.session("blocker");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  it.each([
    ["regular", "claim_first"],
    ["regular", "nudge_first"],
    ["collab", "claim_first"],
    ["collab", "nudge_first"],
  ] as const)(
    "exactly one of the dream and the %s task's reminder wins (%s)",
    async (kind, order) => {
      vi.mocked(sendRuntimeCommand).mockClear();
      const f = await seedRestingCoordinator(seeder.db, kind);
      const sendDream = vi.fn(() => Promise.resolve(undefined));
      const deps = dreamDormancyDeps(() => new Date(), sendDream);
      const claim = () => initiateDormancyDream(first.db, f.dreamer, f.task, f.anchor, deps);
      const nudge = () =>
        kind === "collab"
          ? maybeFireLongIdleWorkersNudge(second.db, f.taskId, new Date())
          : maybeFireUnsubmittedResultNudge(second.db, f.taskId, f.coordinator, "ordinary_task");

      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.taskId]);
      let racers: Promise<boolean>[];
      try {
        if (order === "claim_first") {
          const a = claim();
          await env.waitUntilBlocked(first);
          const b = nudge();
          await env.waitUntilBlocked(second);
          racers = [a, b];
        } else {
          const b = nudge();
          await env.waitUntilBlocked(second);
          const a = claim();
          await env.waitUntilBlocked(first);
          racers = [a, b];
        }
      } finally {
        await blocker.query("COMMIT");
      }
      const [claimed, nudged] = await Promise.all(racers);

      const reminders = await env.readCommitted(
        "SELECT id FROM events WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = $2",
        [f.taskId, kind === "collab" ? "long_idle_workers_nudge" : "unsubmitted_result_nudge"],
      );
      const [row] = await env.readCommitted<{ dreaming_requested_at: Date | null }>(
        "SELECT dreaming_requested_at FROM agents WHERE id = $1",
        [f.dreamer.id],
      );
      const dreamClaimed = row?.dreaming_requested_at != null;
      expect(claimed !== nudged).toBe(true);
      expect(dreamClaimed).toBe(claimed);
      expect(reminders).toHaveLength(nudged ? 1 : 0);
      expect(
        await env.readCommitted(
          "SELECT id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'memory_review'",
          [f.taskId],
        ),
      ).toHaveLength(claimed ? 1 : 0);
      if (claimed)
        await expect(dispatchPendingInputsForAgent(first.db, f.dreamer.id)).resolves.toBe("sent");
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    },
  );
});
