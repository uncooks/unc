import { isJsonObject } from "@/lib/json-value";
import { afterEach, beforeEach, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  integrationOutbox,
  slackResultCardProjections,
  slackResultCardRenders,
} from "@/server/db/schema";
import { bumpResultCards, requestResultCardDeletion } from "@/server/db/result-card-bumps";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import {
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import { runSlackCoreJobPass } from "../helpers/slack-core";
import {
  seedSlackReviewFixture,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";
import { deadlockCount } from "../helpers/postgres-lock-probes";
import { createFakeSlackClient, type FakeSlackWriteOutcome } from "../helpers/fake-slack";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { must } from "../helpers/assert";
describePostgres("Core Result card projection concurrency", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let f: SlackReviewFixture;
  const originalPublicOrigin = process.env.UNC_PUBLIC_URL;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "core-result-cards", schema: { kind: "app" } });
    first = await env.session("core card first");
    second = await env.session("core card second");
    f = await seedSlackReviewFixture(first.db, { proposal: false });
  }, 180_000);

  afterEach(async () => {
    setSlackRoutingClientFactory();
    await env.destroy();
    if (originalPublicOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalPublicOrigin;
  });

  function fakeClient(options: Parameters<typeof createFakeSlackClient>[0] = {}) {
    const fake = createFakeSlackClient({
      trackPostedMessages: true,
      postedMessageEpochSeconds: Math.floor(Date.now() / 1000),
      ...options,
      authTest: {
        team_id: f.slack.integration.externalWorkspaceId,
        user_id: f.slack.integration.botUserId,
      },
    });
    setSlackRoutingClientFactory(() => fake);
    return fake;
  }

  async function projection() {
    const [row] = await first.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, f.card.id));
    return must(row, "core Result projection");
  }

  async function renders() {
    return first.db
      .select()
      .from(slackResultCardRenders)
      .where(eq(slackResultCardRenders.projectionId, f.card.id))
      .orderBy(slackResultCardRenders.generation);
  }

  async function operations() {
    const rows = await first.db
      .select({ operation: integrationOutbox })
      .from(integrationOutbox)
      .innerJoin(slackResultCardRenders, eq(slackResultCardRenders.opId, integrationOutbox.id))
      .where(eq(slackResultCardRenders.projectionId, f.card.id))
      .orderBy(integrationOutbox.createdAt, integrationOutbox.id);
    return rows.map(({ operation }) => operation);
  }

  const cardCalls = (fake: ReturnType<typeof createFakeSlackClient>, method: string) =>
    fake.callsTo(method).filter(({ args }) => isJsonObject(args) && Array.isArray(args.entities));

  const dispatch = (session: PostgresSession) =>
    runSlackCoreJobPass(session.db, createIntegrationOutboxDispatchJob(session.db));

  it("leaves a core bump that races post confirmation for an in-place update", async () => {
    const baseline = await projection();
    const originalRender = must((await renders())[0], "initial immutable render");
    const entered = barrier();
    const response = barrier();
    const fake = fakeClient({
      onPost: async () => {
        entered.release();
        await response.wait;
      },
    });
    const sending = dispatch(first);
    const observed = Promise.allSettled([sending]);
    try {
      await Promise.race([
        entered.wait,
        sending.then(() => {
          throw new Error("dispatch finished before reaching the provider gate");
        }),
      ]);
      await bumpResultCards(second.db, f.submitted.attemptId);
      expect(await projection()).toMatchObject({
        generation: baseline.generation + 1,
        queuedGeneration: baseline.queuedGeneration,
        messageTs: null,
      });
      response.release();
      await sending;
      expect(await projection()).toMatchObject({
        generation: baseline.generation + 1,
        queuedGeneration: baseline.generation + 1,
      });
      expect((await operations()).map(({ op, status }) => ({ op, status }))).toEqual([
        { op: "result_card", status: "sent" },
        { op: "update", status: "pending" },
      ]);
      await dispatch(second);
      expect(cardCalls(fake, "chat.postMessage")).toHaveLength(1);
      expect(cardCalls(fake, "chat.update")).toHaveLength(1);
      expect((await operations()).every((op) => op.status === "sent")).toBe(true);
      // The render's content stays immutable; the post records Slack's (clean) warnings on it.
      expect((await renders())[0]).toEqual({ ...originalRender, providerWarnings: [] });
      expect((await renders()).at(-1)?.content).toEqual((await projection()).desiredRender);
    } finally {
      response.release();
      await observed;
    }
  });

  it("retracts the core card after invalidation races an in-flight update", async () => {
    const entered = barrier();
    const response = barrier();
    let hold = false;
    const fake = fakeClient({
      onUpdate: async () => {
        if (hold) {
          entered.release();
          await response.wait;
        }
      },
    });
    await dispatch(first);
    await dispatch(first);
    const baseline = await projection();
    const prefix = await operations();
    hold = true;
    await bumpResultCards(first.db, f.submitted.attemptId);
    const sending = dispatch(first);
    const observed = Promise.allSettled([sending]);
    try {
      await Promise.race([
        entered.wait,
        sending.then(() => {
          throw new Error("dispatch finished before reaching the provider gate");
        }),
      ]);
      await requestResultCardDeletion(second.db, f.submitted.attemptId);
      expect(await projection()).toMatchObject({
        generation: baseline.generation + 2,
        queuedGeneration: baseline.generation + 2,
        desiredDeleted: true,
      });
      response.release();
      await sending;
      await dispatch(second);
      const ops = (await operations()).slice(prefix.length);
      expect(ops.map(({ op, status }) => ({ op, status }))).toEqual([
        { op: "update", status: "sent" },
        { op: "delete", status: "sent" },
      ]);
      expect(ops[1]?.dependsOnOpId).toBe(ops[0]?.id);
      expect(fake.callsTo("chat.delete")).toHaveLength(1);
      expect(cardCalls(fake, "chat.postMessage")).toHaveLength(1);
    } finally {
      response.release();
      await observed;
    }
  });

  it("reconciles an ambiguous core update with another update and no post", async () => {
    const outcomes: FakeSlackWriteOutcome[] = [];
    const fake = fakeClient({ updateOutcomes: outcomes });
    await dispatch(first);
    await dispatch(first);
    const baseline = await projection();
    const updates = cardCalls(fake, "chat.update").length;
    outcomes.push(
      ...Array.from({ length: updates }, (): FakeSlackWriteOutcome => ({ kind: "success" })),
      { kind: "applied_then_timeout" },
    );
    await bumpResultCards(first.db, f.submitted.attemptId);
    await dispatch(first);
    expect((await operations()).at(-1)).toMatchObject({ op: "update", status: "unconfirmed" });
    await runSlackCoreJobPass(first.db, createIntegrationOutboxReconcileJob(first.db), {
      now: new Date(Date.now() + 60 * 60_000),
    });
    expect(cardCalls(fake, "chat.update")).toHaveLength(updates + 2);
    expect(cardCalls(fake, "chat.postMessage")).toHaveLength(1);
    expect((await operations()).at(-1)).toMatchObject({ op: "update", status: "sent" });
    expect(await projection()).toMatchObject({
      generation: baseline.generation + 1,
      queuedGeneration: baseline.generation + 1,
    });
  });

  it("coalesces a confirmed card's acceptance into one delivered update", async () => {
    const fake = fakeClient();
    await dispatch(first);
    await dispatch(first);
    const baseline = await projection();
    const prefix = await operations();
    const updates = cardCalls(fake, "chat.update").length;
    const state = must(await resolveTaskState(second.db, f.task.taskId), "current task state");
    await acceptResultAttempt(second.db, {
      taskId: f.task.taskId,
      resultId: f.submitted.resultId,
      attemptId: f.submitted.attemptId,
      actor: { kind: "user", id: f.task.userId },
      decision: "accept",
      commandId: "confirmed-core-card-accept",
      expectedRevision: state.revision,
      expectedCycle: state.cycle,
    });
    const acceptedProjection = await projection();
    expect(acceptedProjection.generation).toBeGreaterThan(baseline.generation);
    expect(acceptedProjection.desiredRender?.entity.entity_payload.fields?.status).toMatchObject({
      value: "Accepted by testuser",
    });
    expect((await renders()).at(-1)?.content).toEqual(acceptedProjection.desiredRender);
    const acceptedOps = (await operations()).slice(prefix.length);
    expect(acceptedOps.map(({ op, status }) => ({ op, status }))).toEqual([
      { op: "update", status: "pending" },
    ]);
    await dispatch(second);
    expect(cardCalls(fake, "chat.update")).toHaveLength(updates + 1);
    expect(cardCalls(fake, "chat.postMessage")).toHaveLength(1);
  });

  it("serializes a core lifecycle bump with post confirmation without a deadlock", async () => {
    const baseline = await projection();
    const entered = barrier();
    const response = barrier();
    const bumped = barrier();
    const commit = barrier();
    fakeClient({
      onPost: async () => {
        entered.release();
        await response.wait;
      },
    });
    const deadlocks = await deadlockCount(env, [first, second]);
    const sending = dispatch(first);
    const observed = Promise.allSettled([sending]);
    let bump: Promise<void> | undefined;
    try {
      await Promise.race([
        entered.wait,
        sending.then(() => {
          throw new Error("dispatch finished before reaching the provider gate");
        }),
      ]);
      bump = second.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM tasks WHERE id = ${f.task.taskId} FOR UPDATE`);
        await tx.execute(
          sql`SELECT id FROM result_attempts WHERE id = ${f.submitted.attemptId} FOR UPDATE`,
        );
        await bumpResultCards(tx, f.submitted.attemptId);
        bumped.release();
        await commit.wait;
      });
      const both = Promise.allSettled([sending, bump]);
      await Promise.race([
        bumped.wait,
        bump.then(() => {
          throw new Error("bump finished before reaching its commit gate");
        }),
      ]);
      response.release();
      expect(await env.waitUntilBlocked(first, { operation: sending })).toContain(second.pid);
      commit.release();
      expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await projection()).toMatchObject({
        generation: baseline.generation + 1,
        queuedGeneration: baseline.generation + 1,
      });
      expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      await dispatch(second);
      expect((await operations()).map(({ status }) => status)).toEqual(["sent", "sent"]);
    } finally {
      response.release();
      commit.release();
      await Promise.allSettled([sending, ...(bump ? [bump] : [])]);
      await observed;
    }
  });
});
