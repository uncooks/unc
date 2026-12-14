import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { taskEffects } from "@/server/db/schema";
import {
  armOriginKeyEffects,
  EffectOriginConflictError,
  loadOriginKeyEffect,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { claimEffects } from "@/server/task-state/effects/claim";
import { completeEffect } from "@/server/task-state/effects/lease";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("stable task-effect origins under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "task_effect_origin", schema: { kind: "app" } });
    seeder = await env.session("effect-origin-seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("returns one semantic winner, one lease, and one exact-token finalization", async () => {
    const subject = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `effect-origin-${crypto.randomUUID().slice(0, 8)}`,
    });
    const origin = {
      taskId: subject.taskId,
      originKey: stableTaskEffectOriginKey("queue_membership", crypto.randomUUID()),
      originCycle: 1,
    };
    const intent = {
      kind: "web_push" as const,
      target: "shared-subscription",
      payload: {
        subscriptionId: "shared-subscription",
        title: "Queued",
        body: "One owner",
      },
    };
    const firstPrepared = preallocateEffectIntents([intent]);
    const secondPrepared = preallocateEffectIntents([intent]);
    const firstIntent = firstPrepared[0];
    const secondIntent = secondPrepared[0];
    if (!firstIntent || !secondIntent) throw new Error("expected duplicate origin intents");

    const first = await env.session("effect-origin-first");
    const second = await env.session("effect-origin-second");
    const inserted = barrier();
    const release = barrier();
    const firstRun = first.db.transaction(async (tx) => {
      const [winner] = await armOriginKeyEffects(tx, origin, firstPrepared);
      inserted.release();
      await release.wait;
      return winner;
    });
    await inserted.wait;
    const secondRun = second.db.transaction(async (tx) => {
      const [winner] = await armOriginKeyEffects(tx, origin, secondPrepared);
      return winner;
    });

    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(await settleState(secondRun)).toBe("pending");
    release.release();
    const [firstWinner, secondWinner] = await Promise.all([firstRun, secondRun]);
    expect(firstWinner?.id).toBe(firstIntent.id);
    expect(secondWinner?.id).toBe(firstIntent.id);
    expect(secondWinner?.id).not.toBe(secondIntent.id);

    const rows = await seeder.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.originKey, origin.originKey));
    expect(rows).toHaveLength(1);

    const [claimed] = await claimEffects(seeder.db, {
      effectIds: [firstIntent.id, secondIntent.id],
      limit: 2,
    });
    if (!claimed) throw new Error("expected one stable-origin lease");
    expect(claimed.id).toBe(firstIntent.id);
    const loadedLease = await first.db.transaction((tx) =>
      loadOriginKeyEffect(tx, origin, firstIntent),
    );
    expect(loadedLease).toMatchObject({
      state: "leased",
      leaseToken: claimed.leaseToken,
    });

    await expect(
      completeEffect(seeder.db, { id: claimed.id, leaseToken: "not-the-owner" }),
    ).resolves.toEqual({ outcome: "lost_lease" });
    await expect(
      completeEffect(seeder.db, { id: claimed.id, leaseToken: claimed.leaseToken }),
    ).resolves.toMatchObject({ outcome: "applied", effect: { state: "succeeded" } });
    const [finalized] = await seeder.db
      .select({ state: taskEffects.state, leaseToken: taskEffects.leaseToken })
      .from(taskEffects)
      .where(eq(taskEffects.id, claimed.id));
    expect(finalized).toEqual({ state: "succeeded", leaseToken: null });

    await Promise.all([first.end(), second.end()]);
  });

  it("lets one competing semantic set own an origin and replays its full set", async () => {
    const subject = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `effect-origin-set-${crypto.randomUUID().slice(0, 8)}`,
    });
    const origin = {
      taskId: subject.taskId,
      originKey: stableTaskEffectOriginKey("semantic_set", crypto.randomUUID()),
      originCycle: 1,
    };
    const winning = preallocateEffectIntents([
      {
        kind: "web_push",
        target: "winner-subscription",
        payload: {
          subscriptionId: "winner-subscription",
          title: "Winner",
          body: "first effect",
        },
      },
      {
        kind: "db_repair",
        target: "winner-repair",
        payload: { repairKey: "winner-repair" },
      },
    ]);
    const competing = preallocateEffectIntents([
      {
        kind: "web_push",
        target: "loser-secret-target",
        payload: {
          subscriptionId: "loser-secret-target",
          title: "Loser",
          body: "super-secret-loser-payload",
        },
      },
      {
        kind: "queue_hint",
        target: "loser-queue",
        payload: { queueId: "loser-queue" },
      },
    ]);
    const first = await env.session("effect-set-first");
    const second = await env.session("effect-set-second");
    const inserted = barrier();
    const release = barrier();
    const firstRun = first.db.transaction(async (tx) => {
      const winners = await armOriginKeyEffects(tx, origin, winning);
      inserted.release();
      await release.wait;
      return winners;
    });
    await inserted.wait;
    const secondRun = second.db.transaction((tx) => armOriginKeyEffects(tx, origin, competing));

    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    expect(await settleState(secondRun)).toBe("pending");
    release.release();
    const firstWinners = await firstRun;
    expect(firstWinners.map((row) => row.id)).toEqual(winning.map((intent) => intent.id));
    let conflict: Error | null = null;
    try {
      await secondRun;
    } catch (error) {
      conflict = error instanceof Error ? error : new Error(String(error));
    }
    expect(conflict).toBeInstanceOf(EffectOriginConflictError);
    expect(String(conflict)).not.toContain("loser-secret-target");
    expect(String(conflict)).not.toContain("super-secret-loser-payload");

    const replay = preallocateEffectIntents([
      {
        kind: "web_push",
        target: "winner-subscription",
        payload: {
          subscriptionId: "winner-subscription",
          title: "Winner",
          body: "first effect",
        },
      },
      {
        kind: "db_repair",
        target: "winner-repair",
        payload: { repairKey: "winner-repair" },
      },
    ]);
    const replayWinners = await second.db.transaction((tx) =>
      armOriginKeyEffects(tx, origin, replay),
    );
    expect(replayWinners.map((row) => row.id)).toEqual(winning.map((intent) => intent.id));
    const rows = await seeder.db
      .select({ kind: taskEffects.effectKind, target: taskEffects.target })
      .from(taskEffects)
      .where(eq(taskEffects.originKey, origin.originKey));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        { kind: "web_push", target: "winner-subscription" },
        { kind: "db_repair", target: "winner-repair" },
      ]),
    );
    await Promise.all([first.end(), second.end()]);
  });
});
