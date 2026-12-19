/**
 * A Result round opening and the coordinator review dream claim both lock the
 * task row, then its state row. Whichever commits first decides: a committed
 * round makes the claim decline with no dream prompt, and a committed claim
 * holds the round back until the dream is recorded.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { agents, artifacts, runtimes } from "@/server/db/schema";
import { initiateCoordinatorDreaming } from "@/server/engine/lifecycle";
import { openRound } from "@/server/engine/validation-rounds";
import { createTaskQuiescenceJob } from "@/server/engine/task-quiescence-job";
import { armTaskQuiescence } from "@/server/scheduler/due-work-producers";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { seedDreamReview } from "../helpers/dream-review";
import { createValidatorTopology } from "../helpers/fixtures";
import { TEST_CONNECTION_ID } from "../helpers/runtime-signal";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { nowaitProbe } from "../helpers/postgres-lock-probes";
import type { AppDb } from "@/server/db/client";

vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
  authorityForRuntime: vi.fn((id: string) => sessionAuthority(id, TEST_CONNECTION_ID, 0)),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (
        ...args: Parameters<typeof import("@/server/runtime/commands").sendRuntimeCommand>
      ) => {
        const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
        return acceptRuntimeCommand(...args);
      },
    ),
  };
});

/** An idle coordinator in Result review that owes its review dream, plus one validator role. */
async function seedReviewWithValidator(db: AppDb) {
  const fixture = await seedDreamReview(db);
  await db
    .update(runtimes)
    .set({ connectionLeaseAt: new Date() })
    .where(eq(runtimes.id, fixture.runtimeId));
  await db.insert(artifacts).values({
    seq: 1,
    id: crypto.randomUUID(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    type: "commit",
    title: "work",
    refData: { branch: fixture.coordinator.branchName, sha: "a".repeat(40), message: "work" },
    createdAt: new Date(Date.now() - 60 * 60 * 1000),
  });
  const topology = await createValidatorTopology(db, fixture, { count: 1, state: "unknown" });
  const validator = topology.validators[0];
  if (!validator) throw new Error("missing validator");
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
  if (!coordinator) throw new Error("missing coordinator");
  return {
    ...fixture,
    coordinator,
    validatorAgentId: validator.agent.id,
    roleSlug: validator.roleName,
  };
}

describePostgres("Result round opening vs coordinator review dream claim", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let opener: PostgresSession;
  let dreamer: PostgresSession;
  let blocker: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "review_dream_round", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    opener = await env.session("opener");
    dreamer = await env.session("dreamer");
    blocker = await env.session("blocker");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  it.each(["round_first", "dream_first"] as const)(
    "the first committer decides (%s)",
    async (order) => {
      const f = await seedReviewWithValidator(seeder.db);
      const open = () =>
        openRound(opener.db, {
          target: {
            kind: "result",
            taskId: f.taskId,
            resultId: f.resultId,
            attemptId: f.attemptId,
          },
          requester: { kind: "system", validatorOwnerTaskId: f.taskId },
          passes: [{ roleSlug: f.roleSlug, assignment: "Review the Result." }],
        });
      const claim = () => initiateCoordinatorDreaming(dreamer.db, f.coordinator);

      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.taskId]);
      let racers: [ReturnType<typeof open>, ReturnType<typeof claim>];
      try {
        if (order === "round_first") {
          const a = open();
          await env.waitUntilBlocked(opener);
          const b = claim();
          await env.waitUntilBlockedBy([dreamer], blocker);
          racers = [a, b];
        } else {
          const b = claim();
          await env.waitUntilBlocked(dreamer);
          const a = open();
          await env.waitUntilBlockedBy([opener], blocker);
          racers = [a, b];
        }
        // A blocked opener must not hold a validator needed by a task-first dream flush.
        expect(
          await nowaitProbe(seeder, "SELECT id FROM agents WHERE id = $1 FOR UPDATE NOWAIT", [
            f.validatorAgentId,
          ]),
        ).toBe("acquired");
      } finally {
        await blocker.query("COMMIT");
      }
      await Promise.all(racers);

      const rounds = await env.readCommitted<{ status: string }>(
        "SELECT status FROM validation_rounds WHERE task_id = $1 AND target_kind = 'result'",
        [f.taskId],
      );
      expect(rounds).toEqual([{ status: "running" }]);
      const prompts = await env.readCommitted(
        "SELECT id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'memory_review'",
        [f.taskId],
      );
      const [coordinator] = await env.readCommitted<{ dreaming_requested_at: Date | null }>(
        "SELECT dreaming_requested_at FROM agents WHERE id = $1",
        [f.coordinator.id],
      );
      if (order === "round_first") {
        expect(prompts).toHaveLength(0);
        expect(coordinator?.dreaming_requested_at).toBeNull();
      } else {
        expect(prompts).toHaveLength(1);
        expect(coordinator?.dreaming_requested_at).toBeInstanceOf(Date);
      }
    },
  );
  it("a quiescence pass resumed after lease replacement cannot duplicate its dream prompt", async () => {
    const f = await seedReviewWithValidator(seeder.db);
    const now = new Date();
    await armTaskQuiescence(seeder.db, f.taskId, { now });
    const entered = barrier();
    const release = barrier();
    let passes = 0;
    const job = createTaskQuiescenceJob(dreamer.db, {
      leaseMs: 60_000,
      run: async () => {
        passes += 1;
        if (passes === 1) {
          entered.release();
          await release.wait;
        }
        await initiateCoordinatorDreaming(dreamer.db, f.coordinator);
      },
    });
    const first = (await job.claim(dreamer.db, { limit: 1, now }))[0];
    if (!first) throw new Error("missing quiescence claim");
    const running = executeDueWorkItem(job, first);
    await entered.wait;
    try {
      // Scheduler expiry first records retry backoff, then admits a fresh token.
      expect(
        await job.claim(opener.db, { limit: 1, now: new Date(now.getTime() + 60_001) }),
      ).toEqual([]);
      const next = (
        await job.claim(opener.db, { limit: 1, now: new Date(now.getTime() + 63_000) })
      )[0];
      if (!next) throw new Error("missing replacement quiescence claim");
      await executeDueWorkItem(job, next);
    } finally {
      release.release();
      await running;
    }
    expect(passes).toBe(2);
    expect(
      await env.readCommitted(
        "SELECT id FROM pending_agent_inputs WHERE task_id = $1 AND kind = 'memory_review'",
        [f.taskId],
      ),
    ).toHaveLength(1);
  });
});
