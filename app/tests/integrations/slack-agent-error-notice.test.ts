import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
/**
 * The agent-error Slack notice, driven through the writers that produce it.
 *
 * Every case below goes through a REAL writer, and that is the whole point of
 * the file. The four allowlisted types are written by three different pieces of
 * code and only one of them ever passes an error type through the task-state
 * kernel:
 *
 *   * `quota_exceeded` / `auth_failure` — `runtime/signals.ts`, from
 *     `signal.state.errorType`. Its owner mutation carries the OLD
 *     `agents.error_type` forward on purpose, because that column is
 *     control-plane-only, so a test that hand-builds `changes: {errorType}` is
 *     testing a shape no production writer emits;
 *   * `nudge_loop` — `engine/system-input-counter.ts`, a direct row update that
 *     never enters the kernel at all;
 *   * `execution_repo_invalidated` — `engine/agent-execution-repo.ts`.
 *
 * Revert any one arming call and the matching case here goes red.
 */
import { and, eq, like } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  runtimes,
  integrationOutbox,
  projectWebhookDestinations,
  taskChannels,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { agentAttentionBody } from "@/server/integrations/outbound/agent-attention";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedSlackIntegration } from "../helpers/slack";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock, checkedSpyOn } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(
    checkedRuntimeCommandMock(acceptRuntimeCommand),
  );
  return {
    ...actual,
    sendRuntimeCommand: actual.sendRuntimeCommand,
  };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.spyOn(actual, "isRuntimeConnected").mockReturnValue(true),
    runtimeHasCapability: vi.spyOn(actual, "runtimeHasCapability").mockImplementation(() => true),
    authorityForRuntime: vi
      .spyOn(actual, "authorityForRuntime")
      .mockImplementation((runtimeId: string) => ({
        runtimeId,
        connectionId,
        activeConnectionSeq: 0,
        assertHeld: () => Promise.resolve(),
        runFenced: <T>(db: AppDb, fn: (tx: AppDbOrTx) => Promise<T>) => db.transaction(fn),
      })),
  };
});

import { authorityForRuntime, resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import * as events from "@/server/engine/events";
import {
  SYSTEM_INPUT_LOOP_THRESHOLD,
  tryIncrementAndMaybeError,
} from "@/server/engine/system-input-counter";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { flushBackgroundWork } from "@/server/engine/background";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { handleRuntimeSignal, handleRuntimeSocketClosed } from "@/server/runtime/signals";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";

let connectionId: string;
beforeEach(() => {
  connectionId = TEST_CONNECTION_ID;
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
});

/**
 * A Slack-bound running task whose coordinator is attached to a runtime.
 *
 * `lastSpawnAt` is pushed well into the past on purpose: a `quota_exceeded`
 * inside `RESUME_WARMUP_QUOTA_GRACE_MS` of a spawn is dropped as a session
 * replay, and every quota case here wants the genuine error. `lastUsageProbeAt`
 * is stamped for the opposite reason — it keeps the fire-and-forget Claude usage
 * probe in cooldown so no query is still in flight when PGlite closes.
 */
async function fixture() {
  const { db, pglite } = await createTestDatabase();
  const s = await scaffoldTask(db, { freezeGitExecution: true, taskStatus: "running" });
  const integration = await seedSlackIntegration(db, s);

  await db.insert(taskChannels).values({
    taskId: s.taskId,
    provider: "slack",
    kind: "thread",
    logicalKey: "attention",
    coordinates: { installationId: integration.integration.id, channel: "C1", thread_ts: "1.0" },
    result: true,
    accessRevision: integration.integration.accessRevision,
    bindingRevision: integration.binding.bindingRevision,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
  });
  await db
    .update(runtimes)
    .set({
      lastUsageProbeAt: new Date(),
      status: "connected",
      connectionLeaseAt: new Date(),
      // Must match the authority `testSignalContext` synthesizes, or a `working`
      // transition is blocked as `authority_superseded`. Errored transitions do
      // not go live, so they never noticed.
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "working",
      pid: 4242,
      // `resumeRetryParkedAgent` refuses a row with no turn to continue. The
      // exhaustion sequence below replaces that exact process through its
      // stop, exit and spawn-request lifecycle facts.
      turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      lastSpawnAt: new Date(Date.now() - 60 * 60 * 1000),
    })
    .where(eq(agents.taskId, s.taskId));
  return { db, pglite, s, integration, runtimeId };
}

async function signalAgentState(
  db: TestDb,
  runtimeId: string,
  agentId: number,
  state: Record<string, string>,
  signalSequence: number,
): Promise<void> {
  const [owner] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!owner?.turnIncarnationId) throw new Error("signal fixture has no process incarnation");
  const signal: RuntimeSignal = identifiedRuntimeSignal({
    type: "AgentStateChanged",
    agentId: String(agentId),
    executionGeneration: owner.executionGeneration,
    spawnIncarnationId: owner.turnIncarnationId,
    turnEpoch: owner.turnEpoch,
    state,
  });
  await handleRuntimeSignal(
    signal,
    testSignalContext({
      runtimeId,
      connectionId,
      signalId: testSignalId(signalSequence),
      acceptHandshake: () => {
        throw new Error("acceptHandshake should not be called for AgentStateChanged");
      },
    }),
  );
  await flushBackgroundWork();
}

/** Deliver one errored state exactly as a runtime would. */
async function signalErrored(
  db: TestDb,
  runtimeId: string,
  agentId: number,
  errorType: string,
  signalSequence: number,
  quotaResetTime?: string,
) {
  await signalAgentState(
    db,
    runtimeId,
    agentId,
    { newState: "errored", errorType, ...(quotaResetTime && { quotaResetTime }) },
    signalSequence,
  );
}

async function errorNotices(db: TestDb, taskId: string) {
  const rows = await db
    .select()
    .from(integrationOutbox)
    .where(
      and(
        eq(integrationOutbox.taskId, taskId),
        like(integrationOutbox.idempotencyKey, "agent-attention:%"),
      ),
    );
  return rows.map((row) => ({
    key: row.idempotencyKey,
    cap: row.quotaCapKey,
    purpose: row.idempotencyKey.replace(/^agent-attention:[^:]+:/, "agent-errored:"),
    body: "op" in row.payload && row.payload.op === "post" ? row.payload.text : "",
  }));
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function coordinator(f: Fixture) {
  const [agent] = await f.db.select().from(agents).where(eq(agents.id, f.s.coordinator.id));
  if (!agent) throw new Error("Missing coordinator");
  return agent;
}

async function socketLost(f: Fixture) {
  await handleRuntimeSocketClosed(f.runtimeId, sessionAuthority(f.runtimeId, connectionId, 0));
  await flushBackgroundWork();
  expect((await coordinator(f)).state).toBe("unknown");
}

async function snapshot(
  f: Fixture,
  sequence: number,
  entry: Partial<Parameters<typeof activeAgentsSignal>[0][number]>,
) {
  connectionId = crypto.randomUUID();
  await f.db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, f.runtimeId));
  await handleRuntimeSignal(
    activeAgentsSignal(
      [
        {
          agentId: String(f.s.coordinator.id),
          state: "errored",
          pid: 4242,
          worktreePath: "/w",
          errorType: "quota_exceeded",
          ...entry,
        },
      ],
      connectionId,
    ),
    testSignalContext({ connectionId, runtimeId: f.runtimeId, signalId: testSignalId(sequence) }),
  );
  await flushBackgroundWork();
  expect((await coordinator(f)).state).toBe(entry.state ?? "errored");
}

describe("agent-error Slack notice — runtime-signalled types", () => {
  it("speaks when the coordinator hits a provider quota wall it can wait out", async () => {
    const f = await fixture();
    try {
      const resetAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "quota_exceeded", 1, resetAt);
      await signalAgentState(
        f.db,
        f.runtimeId,
        f.s.coordinator.id,
        {
          newState: "errored",
          errorType: "quota_exceeded",
          quotaResetTime: resetAt,
          providerCode: "usage_limit",
        },
        2,
      );
      expect((await coordinator(f)).lastErrorProviderCode).toBe("usage_limit");

      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:quota_exceeded:/);
      // NOT `humanizeErrorDetail`. That copy names a Start button Slack does
      // not have, and its fallback ships the raw enum token.
      //
      // The promise is only honest because the frame carried a parseable reset:
      // `retry_not_before` really does hold it and the scheduler really does
      // re-prompt at it. The no-reset case is the next test.
      expect(notices[0]?.body).toBe(
        "I've hit my usage limit and can't carry on with this right now. I'll pick it back up once the limit resets.",
      );

      // The signalled type is NOT persisted — `agents.error_type` is
      // control-plane-only. This assertion is why the notice cannot be armed
      // from the row or from an owner mutation's `changes`.
      const [row] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id))
        .limit(1);
      expect(row?.state).toBe("errored");
      expect(row?.errorType).toBeNull();

      // The task is still OPEN — an agent erroring without a terminal
      // transition is the exact hole this notice exists for, so no terminal
      // notice fires and nothing else would speak.
      const state = await resolveTaskState(f.db, f.s.taskId);
      expect(state?.phase).not.toBe("closed");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("promises no resumption when the quota wall came with no reset time", async () => {
    const f = await fixture();
    try {
      // `quotaResetTime` is optional on the wire and opencode's HTTP 402 maps to
      // `QuotaExceeded(None)`. `armRetryFor`'s quota arm parks on the instant or
      // on nothing, so this row has `retry_not_before` NULL: nothing is
      // scheduled and nothing will pick the task back up.
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "quota_exceeded", 2);

      const [row] = await f.db
        .select({ retryNotBefore: agents.retryNotBefore })
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id))
        .limit(1);
      expect(row?.retryNotBefore).toBeNull();

      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      const body = notices[0]?.body ?? "";
      expect(body).not.toContain("I'll pick it back up");
      expect(body).toContain("didn't say when it resets");
      // The thread's only way out is a person, so the copy has to say so.
      expect(body).toContain("someone with unc access");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("keeps a provisional notice through reconnect, reset enrichment and re-observation after recovery", async () => {
    const f = await fixture();
    try {
      const id = f.s.coordinator.id;
      const reset = new Date(Date.now() + 3600000).toISOString();
      await seedAgentLifecycleProjection(f.db, id);
      await signalAgentState(
        f.db,
        f.runtimeId,
        id,
        { newState: "errored", errorType: "quota_exceeded", providerCode: "quota_live" },
        11,
      );
      const at = (await coordinator(f)).lastErrorAt;
      expect(at).toBeInstanceOf(Date);
      const [first] = await errorNotices(f.db, f.s.taskId);
      expect(first?.cap).toContain(`:occurrence:${at?.toISOString()}:`);
      await socketLost(f);
      await snapshot(f, 12, { providerCode: "quota_live" });
      await signalAgentState(
        f.db,
        f.runtimeId,
        id,
        {
          newState: "errored",
          errorType: "quota_exceeded",
          providerCode: "quota_live",
          quotaResetTime: reset,
        },
        13,
      );
      expect((await errorNotices(f.db, f.s.taskId))[0]?.cap).toContain(`:reset:${reset}:`);
      await signalAgentState(
        f.db,
        f.runtimeId,
        id,
        {
          newState: "errored",
          errorType: "quota_exceeded",
          quotaResetTime: reset,
          providerCode: "usage_limit",
        },
        14,
      );
      expect((await coordinator(f)).retryNotBefore?.toISOString()).toBe(reset);
      await socketLost(f);
      await snapshot(f, 15, { quotaResetTime: reset, providerCode: "usage_limit" });
      await signalAgentState(f.db, f.runtimeId, id, { newState: "working" }, 16);
      expect((await coordinator(f)).state).toBe("working");
      await signalAgentState(
        f.db,
        f.runtimeId,
        id,
        {
          newState: "errored",
          errorType: "quota_exceeded",
          quotaResetTime: reset,
          providerCode: "usage_limit",
        },
        17,
      );
      expect((await coordinator(f)).state).toBe("errored");
      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.key).toBe(first?.key);
      expect(notices[0]?.body).toBe(first?.body);
      expect(notices[0]?.cap).toContain(`:reset:${reset}:`);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it.each(["slack", "outgoing_webhook"])(
    "keeps A through a reset-less reconnect and posts for B on %s",
    async (provider) => {
      const f = await fixture();
      try {
        if (provider === "outgoing_webhook") {
          const destinationId = crypto.randomUUID();
          await f.db.insert(projectWebhookDestinations).values({
            id: destinationId,
            projectId: f.s.projectId,
            accountId: f.s.accountId,
            name: "Attention",
            url: "https://receiver.example/hook",
          });
          await f.db
            .update(taskChannels)
            .set({
              provider,
              kind: "http_webhook",
              coordinates: { destinationId },
              privacy: "public",
              accessRevision: null,
              bindingRevision: null,
            })
            .where(eq(taskChannels.taskId, f.s.taskId));
        }
        const id = f.s.coordinator.id;
        await seedAgentLifecycleProjection(f.db, id);
        const a = new Date(Date.now() + 3600000).toISOString(),
          b = new Date(Date.now() + 7200000).toISOString();
        await snapshot(f, 21, { quotaResetTime: a, providerCode: "usage_limit" });
        await socketLost(f);
        await snapshot(f, 22, { providerCode: "usage_limit" });
        expect((await coordinator(f)).retryNotBefore?.toISOString()).toBe(a);
        await signalAgentState(
          f.db,
          f.runtimeId,
          id,
          {
            newState: "errored",
            errorType: "quota_exceeded",
            quotaResetTime: b,
            providerCode: "usage_limit",
          },
          23,
        );
        await snapshot(f, 24, { quotaResetTime: a, providerCode: "usage_limit" });
        const notices = await errorNotices(f.db, f.s.taskId);
        expect(notices.map((n) => n.cap).sort()).toEqual([
          expect.stringContaining(`:reset:${a}:`),
          expect.stringContaining(`:reset:${b}:`),
        ]);
        await snapshot(f, 25, { state: "working", errorType: undefined });
        expect((await coordinator(f)).lastErrorAt).toBeNull();
        await socketLost(f);
        await snapshot(f, 26, {
          quotaResetTime: new Date(Date.now() + 10800000).toISOString(),
          providerCode: "usage_limit",
        });
        expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(3);
      } finally {
        await destroyTestDatabase(f.pglite);
      }
    },
  );

  it("does not relabel a legacy notice after its timestamp and reset marker have changed", async () => {
    const f = await fixture();
    try {
      const id = f.s.coordinator.id;
      await seedAgentLifecycleProjection(f.db, id);
      const a = new Date(Date.now() + 3600000).toISOString(),
        b = new Date(Date.now() + 7200000);
      await snapshot(f, 31, { quotaResetTime: a, providerCode: "screen" });
      const at = (await coordinator(f)).lastErrorAt;
      if (!at) throw new Error("Missing occurrence time");
      const [notice] = await errorNotices(f.db, f.s.taskId);
      if (!notice) throw new Error("Missing quota notice");
      const legacy = notice.key.replace(`reset:${a}`, at.toISOString());
      await f.db
        .update(integrationOutbox)
        .set({ quotaCapKey: null, idempotencyKey: legacy })
        .where(eq(integrationOutbox.idempotencyKey, notice.key));
      await f.db.update(agents).set({ retryNotBefore: b }).where(eq(agents.id, id));
      await snapshot(f, 32, { quotaResetTime: b.toISOString(), providerCode: "usage_limit" });
      expect((await coordinator(f)).lastErrorAt?.toISOString()).not.toBe(at.toISOString());
      await socketLost(f);
      await snapshot(f, 33, { quotaResetTime: b.toISOString(), providerCode: "usage_limit" });
      expect(await errorNotices(f.db, f.s.taskId)).toMatchObject([{ key: legacy, cap: null }]);
      const c = new Date(Date.now() + 10800000).toISOString();
      await snapshot(f, 34, { quotaResetTime: c, providerCode: "usage_limit" });
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("does not repeat a held quota when its receipt has been pruned", async () => {
    const f = await fixture();
    try {
      await seedAgentLifecycleProjection(f.db, f.s.coordinator.id);
      await snapshot(f, 41, { providerCode: "quota_live" });
      const [notice] = await errorNotices(f.db, f.s.taskId);
      if (!notice) throw new Error("Missing quota notice");
      await f.db.delete(integrationOutbox).where(eq(integrationOutbox.idempotencyKey, notice.key));
      await socketLost(f);
      await snapshot(f, 42, { providerCode: "quota_live" });
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("speaks when the model provider rejects the credentials", async () => {
    const f = await fixture();
    try {
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "auth_failure", 9);
      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:auth_failure:/);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("leaves a coordinator error that fails its task to the failed-task notice", async () => {
    const f = await fixture();
    try {
      await f.db
        .update(runtimes)
        // A runtime presence holds its connection lease while it reports.
        .set({ capabilities: [], connectionLeaseAt: new Date() })
        .where(eq(runtimes.id, f.runtimeId));
      // The thread the task was started from: the one a failure is posted to.
      await f.db
        .update(tasks)
        .set({ integrationOriginChannelKey: "attention" })
        .where(eq(tasks.id, f.s.taskId));
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "context_exhausted", 10);
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);
      await runEffectSweep(f.db, { kinds: ["coordinator_exhaustion_failure"] });
      const outbox = await f.db
        .select({ key: integrationOutbox.idempotencyKey, payload: integrationOutbox.payload })
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, f.s.taskId));
      // One message about it, and it says the task failed and why.
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);
      const posts = outbox.flatMap((row) =>
        "op" in row.payload && row.payload.op === "post" ? [row.payload.text] : [],
      );
      expect(posts).toEqual([
        "Task failed: coordinator provider error has no automatic recovery (context_exhausted)",
      ]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("speaks for a coordinator sign-in failure on an attributed runtime and keeps the task open", async () => {
    const f = await fixture();
    try {
      await f.db
        .update(runtimes)
        .set({ capabilities: [], connectionLeaseAt: new Date() })
        .where(eq(runtimes.id, f.runtimeId));
      await f.db
        .update(tasks)
        .set({ integrationOriginChannelKey: "attention" })
        .where(eq(tasks.id, f.s.taskId));
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "auth_failure", 11);
      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:auth_failure:/);
      await runEffectSweep(f.db, { kinds: ["coordinator_exhaustion_failure"] });
      const posts = (
        await f.db
          .select({ payload: integrationOutbox.payload })
          .from(integrationOutbox)
          .where(eq(integrationOutbox.taskId, f.s.taskId))
      ).flatMap((row) =>
        "op" in row.payload && row.payload.op === "post" ? [row.payload.text] : [],
      );
      expect(posts.filter((text) => text.startsWith("Task failed"))).toEqual([]);
      const [state] = await f.db
        .select({ phase: taskStates.phase })
        .from(taskStates)
        .where(eq(taskStates.taskId, f.s.taskId));
      expect(state?.phase).not.toBe("closed");
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("stays silent when a reconnect re-fires the same errored state", async () => {
    const f = await fixture();
    try {
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "quota_exceeded", 3);
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(1);

      // The row is already `errored`, so the re-fire proves no edge. Without
      // that gate the `<iso>` discriminator in the purpose key would give a
      // flapping runtime one notice per reconnect.
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "quota_exceeded", 4);
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("posts again when the task recovers and trips the same error a second time", async () => {
    const f = await fixture();
    try {
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "quota_exceeded", 5);
      await f.db
        .update(agents)
        .set({ state: "working", errorType: null, retryNotBefore: null })
        .where(eq(agents.id, f.s.coordinator.id));
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "quota_exceeded", 6);

      // A bare `agent-errored:quota_exceeded` purpose would collide with the
      // first row and report once per task lifetime.
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("arms nothing for a token with no copy at all", async () => {
    const f = await fixture();
    try {
      // `context_length_exceeded` is a legacy free-form token: it normalizes to
      // `unknown`, and neither has a body.
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "context_length_exceeded", 7);
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("arms nothing when a worker errors", async () => {
    const f = await fixture();
    try {
      const workerId = f.s.worker?.id;
      if (workerId === undefined) throw new Error("worker missing");
      // The worker signal already carries the exact authority for this shared
      // runtime. Coordinator delivery must not require a second registry lookup.
      await vi.mocked(authorityForRuntime).withImplementation(
        () => null,
        async () => {
          await signalErrored(f.db, f.runtimeId, workerId, "quota_exceeded", 8);
        },
      );
      // A worker erroring is its coordinator's problem, not the channel's.
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

/**
 * The retry gate, driven the only way it can honestly be driven.
 *
 * A `policy: retry` kind — `overloaded`, `rate_limited`, `network` — is on the
 * body allowlist but held back until its restart budget is spent. One overload
 * is a blip the retry pass clears on its own and a message about it is stale
 * before anyone reads it. Three in a row that never clear is a stuck task, and
 * the thread does need to hear about that.
 *
 * Two things this sequence must NOT do, both of which would make it prove the
 * opposite of its claim:
 *
 *   * hand-update the row back to `working`. That would skip the stop, exit and
 *     replacement facts the budget accounting hangs off. The helper below
 *     drives those exact lifecycle owners instead;
 *   * deliver an idle between the errors. All four idle branches in
 *     `signals.ts` refund the whole budget — correctly, since reaching idle is
 *     the recovery finishing — so an idle in the middle means the cap is never
 *     reached and the "exactly one at exhaustion" case would go green on zero
 *     notices.
 *
 * The marker is wound back before each resume. Sleeping out a 30s/120s/300s
 * backoff is not an option and nothing else on the row is touched.
 */
describe("agent-error Slack notice — a retryable kind waits for its budget", () => {
  /** Wind the armed marker past due, then re-prompt through the real resume. */
  async function retryOnce(f: Awaited<ReturnType<typeof fixture>>) {
    await f.db
      .update(agents)
      .set({ retryNotBefore: new Date(Date.now() - 60_000) })
      .where(eq(agents.id, f.s.coordinator.id));
    await resumeRetryParkedAgent(f.db, { agentId: f.s.coordinator.id });
    const [stopping] = await f.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.s.coordinator.id))
      .limit(1);
    if (!stopping?.lastLifecycleEventId || !stopping.turnIncarnationId) {
      throw new Error("retry stop has no exact lifecycle owner");
    }
    await f.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.s.taskId,
        agentId: f.s.coordinator.id,
        dedupeKey: `slack-error-retry-exit:${String(stopping.executionGeneration)}:${stopping.turnIncarnationId}`,
        previousLifecycleEventId: stopping.lastLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: f.s.coordinator.id,
          runtimeId: f.runtimeId,
          executionGeneration: stopping.executionGeneration,
          spawnIncarnationId: stopping.turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    await resumeRetryParkedAgent(f.db, { agentId: f.s.coordinator.id });
    const [row] = await f.db
      .select({ state: agents.state, restartAttempts: agents.restartAttempts })
      .from(agents)
      .where(eq(agents.id, f.s.coordinator.id))
      .limit(1);
    // Guard rather than assertion: every case below is meaningless if the
    // resume silently declined and the row never left `errored`.
    if (row?.state !== "unknown")
      throw new Error(`resume did not re-prompt: ${String(row?.state)}`);
    return row.restartAttempts;
  }

  it("stays quiet while retries remain", async () => {
    const f = await fixture();
    try {
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 20);

      const [row] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id))
        .limit(1);
      // Armed, so something IS going to happen. That is why nobody is told.
      expect(row?.retryReason).toBe("overloaded");
      expect(row?.restartAttempts).toBe(1);
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);

      expect(await retryOnce(f)).toBe(1);
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 21);
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);

      expect(await retryOnce(f)).toBe(2);
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 22);
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("speaks exactly once when the budget is spent, and not again on a repeat", async () => {
    const f = await fixture();
    try {
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 23);
      await retryOnce(f);
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 24);
      await retryOnce(f);
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 25);
      await retryOnce(f);
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 26);
      await retryOnce(f);
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 27);
      await retryOnce(f);
      expect(await errorNotices(f.db, f.s.taskId)).toEqual([]);

      // Sixth failure, budget spent, nothing armed.
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 28);

      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:overloaded:/);
      // Written for the exhausted case because that is the only case it posts
      // in, and it names a control the reader has: the thread itself.
      expect(notices[0]?.body).toBe(
        "My model provider kept turning me away because it's overloaded. I retried a few times and it hasn't cleared, so I've stopped here. Reply in this thread if you want me to try again.",
      );
      const [row] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id))
        .limit(1);
      expect(row?.retryNotBefore).toBeNull();
      expect(row?.restartAttempts).toBe(5);

      // A seventh identical frame is a repaint or a reconnect: same kind on a row
      // already errored, so the occurrence gate holds. Without it the `<iso>`
      // discriminator in the purpose key would post one message per reconnect
      // for as long as the provider stays down.
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 29);
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("speaks a second time after the task recovers and exhausts the budget again", async () => {
    const f = await fixture();
    try {
      for (const sequence of [30, 31, 32, 33, 34]) {
        await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", sequence);
        await retryOnce(f);
      }
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 35);
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(1);

      // An admitted user reply grants a fresh budget. Runtime state frames keep it.
      await resetCounterForUserAction(f.db, f.s.coordinator.id);
      for (const [sequence, newState] of [
        [36, "working"],
        [47, "idle"],
      ] as const) {
        await signalAgentState(f.db, f.runtimeId, f.s.coordinator.id, { newState }, sequence);
      }
      const [recovered] = await f.db
        .select({ restartAttempts: agents.restartAttempts })
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id))
        .limit(1);
      expect(recovered?.restartAttempts).toBe(0);

      for (const sequence of [37, 38, 39, 40, 41]) {
        await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", sequence);
        await retryOnce(f);
      }
      await signalErrored(f.db, f.runtimeId, f.s.coordinator.id, "overloaded", 42);

      // Two, not one. A bare `agent-errored:overloaded` purpose would collide
      // with the first row and report a stuck task once per task lifetime.
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(2);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("agent-error Slack notice — the writers that bypass the kernel", () => {
  it("speaks when the loop breaker parks the coordinator", async () => {
    const f = await fixture();
    try {
      for (let i = 0; i < SYSTEM_INPUT_LOOP_THRESHOLD; i++) {
        await tryIncrementAndMaybeError(f.db, {
          taskId: f.s.taskId,
          agentId: f.s.coordinator.id,
          kind: "incomplete_todos_nudge",
          expectedExecutionGeneration: 0,
        });
      }
      const [row] = await f.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id))
        .limit(1);
      expect(row?.errorType).toBe("nudge_loop");

      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:nudge_loop:/);
      expect(notices[0]?.body).toBe(
        "I stopped making progress here and paused myself rather than keep going in circles. Reply in this thread if you want me to try again.",
      );
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  it("speaks when the repository behind the task is invalidated", async () => {
    const f = await fixture();
    try {
      await f.db
        .update(agents)
        .set({
          executionProjectId: f.s.projectId,
          executionRepo: {
            kind: "git",
            projectId: f.s.projectId,
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            readOnly: false,
          },
          worktreePath: "/old/execution-worktree",
        })
        .where(eq(agents.id, f.s.coordinator.id));

      await invalidateAgentExecutionTargets(f.db, { executionProjectId: f.s.projectId });

      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:execution_repo_invalidated:/);

      // Re-asserting the fence must not repeat the sentence: the row is already
      // `errored` and the command replays.
      await invalidateAgentExecutionTargets(f.db, { executionProjectId: f.s.projectId });
      expect(await errorNotices(f.db, f.s.taskId)).toHaveLength(1);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });

  /**
   * The notice has to commit WITH the row it describes.
   *
   * Everything after that commit can throw — this test throws from
   * `publishInsertedTaskEvent`, which sits between the transition and the arm —
   * and the retry that follows is no help at all: the row is already `errored`,
   * the command replays, `transition.replayed` is true, and the arming branch
   * is skipped. Arming after the commit therefore loses the sentence for good,
   * and it loses it silently, which is the failure nobody files a bug about.
   */
  it("keeps the sentence when the publish after the transition throws", async () => {
    const f = await fixture();
    try {
      await f.db
        .update(agents)
        .set({
          executionProjectId: f.s.projectId,
          executionRepo: {
            kind: "git",
            projectId: f.s.projectId,
            repoUrl: "https://github.com/o/r",
            defaultBranch: "main",
            gitProvider: "github",
            readOnly: false,
          },
          worktreePath: "/old/execution-worktree",
        })
        .where(eq(agents.id, f.s.coordinator.id));

      vi.spyOn(events, "publishInsertedTaskEvent").mockRejectedValueOnce(new Error("publish died"));
      await expect(
        invalidateAgentExecutionTargets(f.db, { executionProjectId: f.s.projectId }),
      ).rejects.toThrow("publish died");

      // The row really did flip, so the retry below will replay.
      const [agent] = await f.db
        .select({ errorType: agents.errorType })
        .from(agents)
        .where(eq(agents.id, f.s.coordinator.id));
      expect(agent?.errorType).toBe("execution_repo_invalidated");

      const notices = await errorNotices(f.db, f.s.taskId);
      expect(notices).toHaveLength(1);
      expect(notices[0]?.purpose).toMatch(/^agent-errored:execution_repo_invalidated:/);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(f.pglite);
    }
  });
});

describe("Slack agent-error copy", () => {
  it("splits the quota wall by whether a reset instant was armed", () => {
    const armed = agentAttentionBody("quota_exceeded", "armed");
    expect(armed).toContain("I'll pick it back up once the limit resets");

    // `QuotaExceeded(None)`: nothing armed, nothing coming. The promise above
    // would be read as "no action needed" on a task that is stuck.
    for (const outcome of ["exhausted", null, undefined] as const) {
      const unarmed = agentAttentionBody("quota_exceeded", outcome);
      expect(unarmed, String(outcome)).not.toContain("I'll pick it back up");
      expect(unarmed, String(outcome)).toContain("didn't say when it resets");
    }
  });

  it("covers the allowlist and refuses everything else", () => {
    for (const allowed of [
      "quota_exceeded",
      "nudge_loop",
      "execution_repo_invalidated",
      "auth_failure",
      // Retryable kinds have copy, but `armSlackAgentErrorNotice` holds it back
      // until the retry budget is spent. The body map itself is unconditional.
      "overloaded",
      "rate_limited",
      "network",
      "context_exhausted",
      "insufficient_credits",
      "policy_refusal",
      "permission_prompt",
    ]) {
      expect(agentAttentionBody(allowed)).toBeTypeOf("string");
    }
    for (const refused of ["context_length_exceeded", "unknown", ""]) {
      expect(agentAttentionBody(refused)).toBeNull();
    }
    // A provider that hands back a whole sentence must never reach a channel:
    // `agents.errorType` accepts 256 free-form characters straight off the wire.
    expect(
      agentAttentionBody("You have exceeded your credit balance; visit example.com to top up."),
    ).toBeNull();
  });

  it("names a policy refusal without quoting the provider", () => {
    // The body is keyed on the token alone, so the provider's refusal text
    // has no way in. Pin the fixed sentence so a later edit cannot start
    // interpolating it.
    expect(agentAttentionBody("policy_refusal")).toBe(
      "My model provider refused this request under its usage policy, so I've stopped. Someone with unc access needs to review the task before I continue.",
    );
  });

  it("never names a control the reader does not have", () => {
    for (const allowed of [
      "quota_exceeded",
      "nudge_loop",
      "execution_repo_invalidated",
      "auth_failure",
      "insufficient_credits",
      "policy_refusal",
      "permission_prompt",
    ]) {
      for (const outcome of ["armed", "exhausted", null] as const) {
        expect(agentAttentionBody(allowed, outcome), allowed).not.toMatch(/\bStart\b/);
      }
    }
  });
});
