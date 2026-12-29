/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies preserve production callbacks at the test boundary */
import { createHash, randomUUID } from "node:crypto";
import { formatTaskRef } from "@/lib/unc-ref";
import { seedSlackIntegration } from "../helpers/slack";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { flushBackgroundWork } from "@/server/engine/background";
import { resultAcceptanceRefusalWarning } from "@/lib/result-acceptance-refusal";
import { resultAcceptanceRefusalTestHooks } from "@/server/engine/results/acceptance-refusal";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { isJsonObject, type JsonObject } from "@/lib/json-value";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import {
  accountIntegrations,
  agents,
  externalIdentities,
  integrationDisclosureGrants,
  integrationOutbox,
  members,
  resultReviews,
  todos,
  pendingAgentInputs,
  taskStates,
  slackBreakoutIntents,
  slackChannelOffers,
  slackSummaryDrafts,
  taskChannels,
  taskInputMailbox,
  users,
} from "@/server/db/schema";
import { jsonStringField } from "@/lib/json-value";
import { ulid } from "ulid";
import { handleSlackInteractivityRequest } from "@/server/integrations/slack/ingress";
import {
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { registerChannelTools } from "@/server/mcp/channel-tools";
import { okJson, type ToolRegistrar } from "@/server/mcp/register-tools";
import type { JsonValue } from "@/lib/json-value";
import { buildMcpSession } from "../helpers/fixtures";
import {
  captureSlackAfter,
  createSlackCoreOffers,
  requireFixtureValue as required,
  runSlackCoreJobPass,
  signedSlackInteractivityRequest,
  SLACK_CORE,
} from "../helpers/slack-core";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import { prevalidateCapabilityPress } from "@/server/integrations/routing/capability-prevalidation";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import {
  normalizeSlackPress,
  slackCapabilityActionId,
  slackCapabilityValue,
} from "@/server/integrations/slack/press-normalize";
import { processSlackPressInline } from "@/server/integrations/slack/press-response";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { deadlockCount, expectRowLockWait, nowaitProbe } from "../helpers/postgres-lock-probes";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  REVIEWER_SLACK_USER,
  seedSlackReviewFixture,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";

// The race fixture starts real task/agent lifecycles; only the runtime transport is simulated.
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

import {
  recordDisclosureUnfurl,
  revokeDisclosureGrant,
} from "@/server/integrations/outbound/disclosure-grants";
import { persistSlackUnfurlProjection } from "@/server/integrations/slack/provider-storage";
import { unfurlSourceFingerprint } from "@/server/integrations/slack/unfurl-disclosure";
import type { SlackUnfurlMap } from "@/server/integrations/slack/client";

import {
  restampLegacyPendingAnswer,
  seedLegacyPendingAnswer,
  uiQuestionFixtureOnDb,
} from "../helpers/ui-question-fixture";
import { answerQuestionAsUser, runBrowserQuestionAction } from "@/server/engine/todos";

interface CommitGate {
  db: AppDb;
  bodyDone: Promise<void>;
  commit(): void;
}

/** Park only the transaction that writes the decision, after its body and before COMMIT. */
function gateDecisionCommit(session: PostgresSession, attemptId: string): CommitGate {
  const done = barrier();
  const mayCommit = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          const [review] = await tx
            .select({ id: resultReviews.id })
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, attemptId))
            .limit(1);
          if (review) {
            done.release();
            await mayCommit.wait;
          }
          return result;
        });
    },
  }) as AppDb;
  return {
    db,
    bodyDone: done.wait,
    commit: () => {
      mayCommit.release();
    },
  };
}

function press(fixture: SlackReviewFixture, kind = "result.accept"): JsonObject {
  return {
    type: "block_actions",
    user: { id: REVIEWER_SLACK_USER },
    trigger_id: randomUUID(),
    response_url: "https://hooks.slack.com/actions/T1/1/race",
    channel: { id: "C_REVIEW" },
    message: { ts: "1700000001.000001", thread_ts: "1700000000.000001" },
    actions: [
      {
        action_id: slackCapabilityActionId(kind),
        action_ts: randomUUID(),
        value: slackCapabilityValue({
          kind,
          targetId: fixture.card.id,
          taskId: fixture.task.taskId,
          generation: fixture.card.generation,
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
      },
    ],
  };
}

describePostgres("Slack Result card decision races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeAll(async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    env = await createPostgresTestEnv({
      label: "slack-result-card-actions",
      schema: { kind: "app" },
    });
    [seed, first, second] = await Promise.all([
      env.session("card seeder"),
      env.session("first core decision"),
      env.session("second core decision"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    setSlackRoutingClientFactory();
    vi.unstubAllEnvs();
    setTestDb(null);
    await env.destroy();
  });

  async function admit(f: SlackReviewFixture, payload: JsonObject) {
    const normalized = normalizeSlackPress(f.slack.integration, payload);
    if (!normalized) throw new Error("press normalization failed");
    expect(await prevalidateCapabilityPress(seed.db, normalized.occurrence)).toBeUndefined();
    const admitted = await seed.db.transaction(async (tx) => {
      await prepareInboxAdmissionAccount(tx, normalized.occurrence.accountId);
      return admitInboxOccurrence(tx, normalized.occurrence);
    });
    if (!admitted.deliveryId) throw new Error("press admission missing delivery");
    return { ...admitted, deliveryId: admitted.deliveryId };
  }
  type Admitted = Awaited<ReturnType<typeof admit>>;

  async function changesPayload(f: SlackReviewFixture, text = "Explain the rollout plan.") {
    const fake = createFakeSlackClient();
    const opener = normalizeSlackPress(
      f.slack.integration,
      press(f, "result.request_changes_open"),
    );
    if (!opener) throw new Error("opener normalization failed");
    const after: (() => Promise<void>)[] = [];
    await processSlackPressInline(seed.db, f.slack.integration, opener, {
      clientFactory: () => fake,
      budgetMs: 20_000,
      after: (work) => {
        after.push(work);
      },
    });
    for (const work of after) await work();
    const args = fake.callsTo("views.open").at(-1)?.args;
    const candidate = args && isJsonObject(args) ? (args.view ?? null) : null;
    const view = isJsonObject(candidate) ? candidate : null;
    if (!view || typeof view.private_metadata !== "string")
      throw new Error("changes modal missing");
    const metadata = view.private_metadata;
    return (): JsonObject => ({
      type: "view_submission",
      user: { id: REVIEWER_SLACK_USER },
      trigger_id: randomUUID(),
      view: {
        id: "VRESULT",
        hash: randomUUID(),
        private_metadata: metadata,
        state: { values: { feedback: { feedback: { value: text } } } },
      },
    });
  }

  function reviews(f: SlackReviewFixture) {
    return env.readCommitted<{ state: string; decision: string; actor_user_id: string }>(
      "SELECT state, decision, actor_user_id FROM result_reviews WHERE attempt_id = $1",
      [f.submitted.attemptId],
    );
  }
  async function assertTransition(f: SlackReviewFixture, decision: "accept" | "changes_requested") {
    expect(await reviews(f)).toEqual([
      { state: "committed", decision, actor_user_id: f.task.userId },
    ]);
    expect(
      await env.readCommitted(
        "SELECT event_type FROM events WHERE task_id = $1 AND event_type IN ('ResultAccepted', 'ResultChangesRequested')",
        [f.task.taskId],
      ),
    ).toEqual([
      { event_type: decision === "accept" ? "ResultAccepted" : "ResultChangesRequested" },
    ]);
    expect(
      await env.readCommitted("SELECT state FROM result_attempts WHERE id = $1", [
        f.submitted.attemptId,
      ]),
    ).toEqual([{ state: decision === "accept" ? "accepted" : "changes_requested" }]);
  }
  async function settled(admitted: Admitted) {
    const [row] = await env.readCommitted<{
      status: string;
      decision: string;
      reason: string | null;
    }>("SELECT status, decision, reason FROM integration_inbox_deliveries WHERE id = $1", [
      admitted.deliveryId,
    ]);
    expect(row?.status).toBe("settled");
    return row;
  }
  async function expectLoser(admitted: Admitted) {
    const row = await settled(admitted);
    if (row?.decision === "action") expect(row.reason).toBe("already_applied");
    else {
      expect(row?.decision).toBe("refused");
      expect(["target_stale", "result_review_conflict"]).toContain(row?.reason);
    }
  }

  it("locks the Result card and a different document installation in one ordered batch", async () => {
    const f = await seedSlackReviewFixture(seed.db, { proposal: false });
    const cardInstallationId = f.slack.integration.id;
    const foreign = await seedSlackIntegration(seed.db, f.task, {
      integration: { id: ulid(Date.now() + 60_000), externalWorkspaceId: "TRESULTDOCUMENT" },
    });
    expect(cardInstallationId < foreign.integration.id).toBe(true);
    const ref = formatTaskRef(f.task.projectSlug, f.task.taskNumber);
    const change = await changesPayload(f, `Explain the rollout plan for ${ref}.`);
    await seedProviderDocumentBinding(seed.db, {
      integration: foreign.integration,
      projectId: f.task.projectId,
      projectIntegrationId: foreign.binding.id,
      documentId: f.current.id,
      externalId: "FRESULTDOCUMENT",
    });
    const admitted = await admit(f, change());
    const held = barrier();
    const release = barrier();
    const blocker = second.db.transaction(async (tx) => {
      await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, cardInstallationId))
        .for("update");
      held.release();
      await release.wait;
    });
    void blocker.catch(() => undefined);
    await Promise.race([held.wait, blocker]);
    const committing = processIntegrationDelivery(first.db, admitted.deliveryId);
    void committing.catch(() => undefined);
    try {
      expect(await env.waitUntilBlocked(first, { operation: committing })).toContain(second.pid);
      const [waiting] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [first.pid],
      );
      expect(waiting?.query).toMatch(/select "id" from "account_integrations".*for update/i);
      // The card installation sorts first; waiting on its final lock cannot pin the later owner.
      const probe = await seed.db.transaction((tx) =>
        tx
          .select({ id: accountIntegrations.id })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, foreign.integration.id))
          .for("update", { noWait: true }),
      );
      expect(probe).toEqual([{ id: foreign.integration.id }]);
    } finally {
      release.release();
      await Promise.allSettled([blocker, committing]);
    }
    await committing;
    await assertTransition(f, "changes_requested");
  });

  for (const [leadingKind, trailingKind] of [
    ["accept", "accept"],
    ["changes_requested", "changes_requested"],
    ["accept", "changes_requested"],
    ["changes_requested", "accept"],
  ] as const) {
    it(`commits one transition for concurrent ${leadingKind} then ${trailingKind} core presses`, async () => {
      const f = await seedSlackReviewFixture(seed.db, { proposal: false });
      const changes =
        leadingKind === "changes_requested" || trailingKind === "changes_requested"
          ? await changesPayload(f)
          : undefined;
      const payload = (kind: "accept" | "changes_requested") => {
        if (kind === "accept") return press(f);
        if (!changes) throw new Error("changes payload missing");
        return changes();
      };
      const a = await admit(f, payload(leadingKind));
      const b = await admit(f, payload(trailingKind));
      expect(a.receiptId).not.toBe(b.receiptId);
      const deadlocks = await deadlockCount(env, [first, second]);
      const gate = gateDecisionCommit(first, f.submitted.attemptId);
      const leading = processIntegrationDelivery(gate.db, a.deliveryId);
      const observed = Promise.allSettled([leading]);
      let trailing: Promise<void> | undefined;
      try {
        await Promise.race([
          gate.bodyDone,
          leading.then(() => {
            throw new Error("decision did not reach commit gate");
          }),
        ]);
        expect(await reviews(f)).toEqual([]);
        trailing = processIntegrationDelivery(second.db, b.deliveryId);
        const both = Promise.allSettled([leading, trailing]);
        expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
        expect(await reviews(f)).toEqual([]);
        gate.commit();
        expect((await both).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(await settled(a)).toMatchObject({ decision: "action", reason: null });
        await expectLoser(b);
        await assertTransition(f, leadingKind);
        expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      } finally {
        gate.commit();
        await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
        await observed;
      }
    });
  }

  for (const leader of ["card", "web"] as const) {
    it(`commits one accept when the ${leader} decision holds its transaction`, async () => {
      const f = await seedSlackReviewFixture(seed.db);
      const state = await resolveTaskState(seed.db, f.task.taskId);
      const action = state?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" && candidate.ownerId === f.submitted.attemptId,
      );
      if (!action) throw new Error("accept action missing");
      const admitted = await admit(f, press(f));
      const leaderSession = leader === "card" ? first : second;
      const trailingSession = leader === "card" ? second : first;
      const gate = gateDecisionCommit(leaderSession, f.submitted.attemptId);
      const card = () =>
        processIntegrationDelivery(leader === "card" ? gate.db : first.db, admitted.deliveryId);
      const web = () =>
        acceptResultAsMember(leader === "web" ? gate.db : second.db, {
          taskId: f.task.taskId,
          resultId: f.submitted.resultId,
          attemptId: f.submitted.attemptId,
          actorUserId: f.task.userId,
          commandId: `web-${leader}`,
          action: toTaskAvailableAction(action),
        });
      const deadlocks = await deadlockCount(env, [first, second]);
      const leading = (leader === "card" ? card : web)();
      const observed = Promise.allSettled([leading]);
      let trailing: ReturnType<typeof card> | ReturnType<typeof web> | undefined;
      try {
        await Promise.race([
          gate.bodyDone,
          leading.then(() => {
            throw new Error("decision did not reach commit gate");
          }),
        ]);
        expect(await reviews(f)).toEqual([]);
        trailing = (leader === "card" ? web : card)();
        const both = Promise.allSettled([leading, trailing]);
        expect(await env.waitUntilBlocked(trailingSession, { operation: trailing })).toContain(
          leaderSession.pid,
        );
        expect(await reviews(f)).toEqual([]);
        gate.commit();
        expect((await both).map((result) => result.status)).toEqual(
          leader === "card" ? ["fulfilled", "rejected"] : ["fulfilled", "fulfilled"],
        );
        if (leader === "card") {
          await expect(trailing).rejects.toThrow(/stale|already|no longer|not submitted/);
          expect(await settled(admitted)).toMatchObject({ decision: "action", reason: null });
        } else await expectLoser(admitted);
        await assertTransition(f, "accept");
        expect(await deadlockCount(env, [first, second])).toBe(deadlocks);
      } finally {
        gate.commit();
        await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
        await observed;
      }
    });
  }

  it("a refused Accept whose nudge waits on a held task lock replies still-processing, then warns", async () => {
    const f = await seedSlackReviewFixture(seed.db, { proposal: false });
    await seed.db.insert(agents).values({
      taskId: f.task.taskId,
      roleId: f.task.workerRoleId,
      state: "idle",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/wt-held-worker",
      branchName: "held-worker",
      wireName: "held-worker",
      instanceIndex: 2,
    });
    const fake = createFakeSlackClient();
    const normalized = normalizeSlackPress(f.slack.integration, press(f));
    if (!normalized) throw new Error("press normalization failed");
    const locked = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let holder: Promise<void> | undefined;
    // After the accept rolled back, another session takes the task-state row
    // the refusal handler needs, so the handler waits past the inline budget.
    resultAcceptanceRefusalTestHooks.beforeHandle = async () => {
      holder = second.db.transaction(async (tx) => {
        await tx
          .select({ id: taskStates.taskId })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.task.taskId))
          .for("update");
        locked.resolve(undefined);
        await release.promise;
      });
      await locked.promise;
    };
    const after: (() => Promise<void>)[] = [];
    const texts = () =>
      fake.callsTo("response_url").map((call) => (isJsonObject(call.args) ? call.args.text : null));
    try {
      await processSlackPressInline(first.db, f.slack.integration, normalized, {
        clientFactory: () => fake,
        budgetMs: 1,
        after: (work) => {
          after.push(work);
        },
      });
      await locked.promise;
      const continuation = Promise.all(after.map((work) => work()));
      expect(await env.waitUntilBlocked(first, { operation: continuation })).toContain(second.pid);
      expect(texts()).toEqual(["This action is still processing. Press again to check it."]);
      release.resolve(undefined);
      await continuation;
      expect(texts()).toEqual([
        "This action is still processing. Press again to check it.",
        resultAcceptanceRefusalWarning("workers_unstopped", "nudged"),
      ]);
      await flushBackgroundWork();
      expect(
        await env.readCommitted<{ kind: string }>(
          "SELECT kind FROM pending_agent_inputs WHERE task_id = $1 AND kind = $2",
          [f.task.taskId, "result_accept_workers_unstopped_nudge"],
        ),
      ).toHaveLength(1);
    } finally {
      resultAcceptanceRefusalTestHooks.beforeHandle = undefined;
      release.resolve(undefined);
      await holder;
    }
  });
});

/** Match a durable decision in its writing transaction, never a timer or provider call. */
function gateOfferCommit(
  session: PostgresSession,
  matches: (db: AppDb) => Promise<boolean>,
): CommitGate {
  const reached = barrier();
  const release = barrier();
  let armed = true;
  const db = new Proxy(session.db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          if (armed && (await matches(tx as unknown as AppDb))) {
            armed = false;
            reached.release();
            await release.wait;
          }
          return result;
        });
    },
  }) as AppDb;
  return {
    db,
    bodyDone: reached.wait,
    commit: () => {
      release.release();
    },
  };
}

describePostgres("Slack offer, disclosure and side-recipient races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  type Offers = Awaited<ReturnType<typeof createSlackCoreOffers>>;

  beforeAll(async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    env = await createPostgresTestEnv({ label: "slack-offer-races", schema: { kind: "app" } });
    [seed, first, second] = await Promise.all([
      env.session("offer fixture"),
      env.session("first offer actor"),
      env.session("second offer actor"),
    ]);
    setTestDb(seed.db);
  }, 180_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    setSlackRoutingClientFactory();
    vi.unstubAllEnvs();
    setTestDb(null);
    await env.destroy();
  });

  async function deliver(db: AppDb, f: Offers, payload: JsonObject) {
    const after = captureSlackAfter();
    const response = await handleSlackInteractivityRequest(
      signedSlackInteractivityRequest(payload, { installationId: f.installation.id }),
      f.installation.id,
      { db, after: after.after, pressClientFactory: () => f.client, pressBudgetMs: 20_000 },
    );
    await after.run();
    expect(response.status).toBe(200);
    const normalized = normalizeSlackPress(f.installation, payload);
    if (!normalized) throw new Error("offer press normalization failed");
    const rows = await env.readCommitted<{
      status: string;
      decision: string;
      reason: string | null;
    }>(
      "SELECT d.status,d.decision,d.reason FROM integration_inbox_deliveries d JOIN integration_inbox i ON i.id = d.inbox_id WHERE i.connection_key = $1 AND i.occurrence_id = $2",
      [f.installation.id, normalized.occurrence.occurrenceId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("settled");
    expect(["action", "refused"]).toContain(rows[0]?.decision);
    if (rows[0]?.decision === "refused")
      expect(["target_stale", "target_unauthorized"]).toContain(rows[0].reason);
    return response;
  }
  const intents = (f: Offers) =>
    seed.db.select().from(slackBreakoutIntents).where(eq(slackBreakoutIntents.taskId, f.task.id));
  const channelById = async (id: string) =>
    required((await seed.db.select().from(taskChannels).where(eq(taskChannels.id, id)))[0]);
  const source = (channel: typeof taskChannels.$inferSelect) => ({
    channel: jsonStringField(channel.coordinates, "channel") ?? "",
    thread: jsonStringField(channel.coordinates, "thread_ts") ?? "",
  });
  const offerState = (id: string, state: string) => async (db: AppDb) =>
    (await db.select().from(slackChannelOffers).where(eq(slackChannelOffers.id, id)))[0]?.state ===
    state;
  const intentState = (id: string, state: string) => async (db: AppDb) =>
    (await db.select().from(slackBreakoutIntents).where(eq(slackBreakoutIntents.id, id)))[0]
      ?.state === state;

  /** Prove the follower actually contends before allowing the leading decision to commit. */
  async function race(
    gate: CommitGate,
    lead: (db: AppDb) => Promise<unknown>,
    follow: (db: AppDb) => Promise<unknown>,
    whileUncommitted: () => Promise<void>,
  ) {
    const before = await deadlockCount(env, [first, second]);
    const leading = lead(gate.db);
    const observed = Promise.allSettled([leading]);
    let trailing: Promise<unknown> | undefined;
    try {
      await Promise.race([
        gate.bodyDone,
        leading.then(() => {
          throw new Error("offer decision missed commit gate");
        }),
      ]);
      await whileUncommitted();
      trailing = follow(second.db);
      const both = Promise.allSettled([leading, trailing]);
      expect(await env.waitUntilBlocked(second, { operation: trailing })).toContain(first.pid);
      await whileUncommitted();
      gate.commit();
      expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await deadlockCount(env, [first, second])).toBe(before);
    } finally {
      gate.commit();
      await Promise.allSettled([leading, ...(trailing ? [trailing] : [])]);
      await observed;
    }
  }

  async function summaryFixture() {
    const f = await createSlackCoreOffers(seed.db);
    const open = await f.offer("breakout");
    await f.drain();
    await f.deliver(f.press(open, "breakout.open"));
    await f.drain();
    const intent = required((await intents(f))[0]);
    const channel = await channelById(required(intent.channelId));
    await seed.db.insert(taskInputMailbox).values({
      taskId: f.task.id,
      deliveryId: randomUUID(),
      sourceChannelIds: [channel.id],
      sender: { userId: f.scaffold.userId },
      payload: "Please share this decision.",
    });
    const summary = await f.offer("summary", channel.id, "Original approved summary");
    await f.drain();
    await f.deliver(f.press(summary, "summary.edit", source(channel)));
    const args = f.client.callsTo("views.open").at(-1)?.args;
    const candidate = args && isJsonObject(args) ? (args.view ?? null) : null;
    if (!isJsonObject(candidate) || typeof candidate.private_metadata !== "string")
      throw new Error("summary modal missing");
    const edit: JsonObject = {
      type: "view_submission",
      team: { id: SLACK_CORE.workspaceId },
      api_app_id: SLACK_CORE.appId,
      user: { id: SLACK_CORE.humanUserId },
      trigger_id: randomUUID(),
      view: {
        id: "VSUMMARY",
        hash: randomUUID(),
        private_metadata: candidate.private_metadata,
        state: { values: { summary: { text: { value: "Edited approved summary" } } } },
      },
    };
    return { ...f, channel, summary, edit };
  }

  for (const winner of ["post", "submit", "cancel"] as const) {
    it(`summary ${winner} commits before the competing Edit/Post and produces only its authorized disclosure`, async () => {
      const f = await summaryFixture();
      const post = f.press(f.summary, "summary.post", source(f.channel));
      const lead =
        winner === "submit"
          ? f.edit
          : winner === "post"
            ? post
            : f.press(f.summary, "summary.cancel", source(f.channel));
      const follow = winner === "submit" ? post : f.edit;
      const gate = gateOfferCommit(
        first,
        offerState(f.summary.id, winner === "cancel" ? "cancelled" : "posted"),
      );
      const grants = () =>
        env.readCommitted<{ id: string }>(
          "SELECT id FROM integration_disclosure_grants WHERE task_id = $1",
          [f.task.id],
        );
      await race(
        gate,
        (db) => deliver(db, f, lead),
        (db) => deliver(db, f, follow),
        async () => {
          expect(await grants()).toEqual([]);
          expect(
            await env.readCommitted("SELECT state FROM slack_channel_offers WHERE id = $1", [
              f.summary.id,
            ]),
          ).toEqual([{ state: "open" }]);
        },
      );
      expect(await grants()).toHaveLength(winner === "cancel" ? 0 : 1);
      const drafts = await seed.db
        .select()
        .from(slackSummaryDrafts)
        .where(eq(slackSummaryDrafts.offerId, f.summary.id));
      expect(drafts).toHaveLength(winner === "cancel" ? 0 : 1);
      if (winner !== "cancel")
        expect(drafts[0]?.body).toContain(
          winner === "submit" ? "Edited approved summary" : "Original approved summary",
        );
      const sends = await env.readCommitted(
        "SELECT id FROM integration_outbox WHERE task_id = $1 AND disclosure_grant_id IS NOT NULL AND op IN ('post', 'create_root')",
        [f.task.id],
      );
      expect(sends).toHaveLength(winner === "cancel" ? 0 : 1);
      await f.drain();
      const publicPosts = f.client
        .callsTo("chat.postMessage")
        .filter(
          (c) =>
            isJsonObject(c.args) &&
            c.args.channel === SLACK_CORE.channelId &&
            typeof c.args.text === "string" &&
            c.args.text.includes("approved summary"),
        );
      expect(publicPosts).toHaveLength(winner === "cancel" ? 0 : 1);
    });
  }

  async function secondOwner(f: Offers) {
    const id = ulid();
    await seed.db.insert(users).values({ id, name: "Other owner", email: `${id}@test.local` });
    await seed.db.insert(members).values({
      id: ulid(),
      organizationId: f.scaffold.accountId,
      userId: id,
      role: "member",
      createdAt: new Date(),
    });
    await seed.db.insert(externalIdentities).values({
      id: ulid(),
      provenance: "admin_mapping",
      accountId: f.scaffold.accountId,
      provider: "slack",
      externalWorkspaceId: SLACK_CORE.workspaceId,
      externalUserId: "UOTHER",
      userId: id,
    });
    const original = f.client.usersInfo.bind(f.client);
    vi.spyOn(f.client, "usersInfo").mockImplementation((user, ...args) =>
      user === "UOTHER"
        ? Promise.resolve({ id: user, team_id: SLACK_CORE.workspaceId })
        : original(user, ...args),
    );
    vi.spyOn(f.client, "conversationsMembers").mockResolvedValue({
      members: [SLACK_CORE.humanUserId, "UOTHER", SLACK_CORE.botUserId],
      nextCursor: null,
    });
    return id;
  }

  for (const owners of ["same", "different"] as const) {
    it(`concurrent breakout presses by ${owners} owners create exactly ${owners === "same" ? "one private root intent" : "two private root intents"}`, async () => {
      const f = await createSlackCoreOffers(seed.db);
      const other = owners === "different" ? await secondOwner(f) : f.scaffold.userId;
      const offer = await f.offer("breakout");
      await f.drain();
      const gate = gateOfferCommit(first, async (db) =>
        Boolean(
          (
            await db
              .select()
              .from(slackBreakoutIntents)
              .where(
                and(
                  eq(slackBreakoutIntents.offerId, offer.id),
                  eq(slackBreakoutIntents.ownerUserId, f.scaffold.userId),
                ),
              )
          )[0],
        ),
      );
      await race(
        gate,
        (db) => deliver(db, f, f.press(offer, "breakout.open")),
        (db) =>
          deliver(
            db,
            f,
            f.press(
              offer,
              "breakout.open",
              undefined,
              owners === "different" ? "UOTHER" : SLACK_CORE.humanUserId,
            ),
          ),
        async () => {
          expect(
            await env.readCommitted("SELECT id FROM slack_breakout_intents WHERE offer_id = $1", [
              offer.id,
            ]),
          ).toEqual([]);
        },
      );
      await f.drain();
      const rows = await intents(f);
      expect(rows).toHaveLength(owners === "same" ? 1 : 2);
      expect(rows.every((r) => r.state === "attached")).toBe(true);
      expect(rows.map((r) => r.ownerUserId).sort()).toEqual(
        [...new Set([f.scaffold.userId, other])].sort(),
      );
      const channels = await env.readCommitted<{
        owner_user_id: string;
        privacy: string;
        status: string;
        roots: string;
      }>(
        "SELECT c.owner_user_id, c.privacy, c.status, (SELECT count(*)::text FROM integration_outbox o WHERE o.channel_id = c.id AND o.op = 'create_root') AS roots FROM task_channels c WHERE c.task_id = $1 AND c.side = true",
        [f.task.id],
      );
      expect(channels).toHaveLength(rows.length);
      expect(
        channels.every((c) => c.privacy === "private" && c.status === "active" && c.roots === "1"),
      ).toBe(true);
      expect(channels.map((c) => c.owner_user_id).sort()).toEqual(
        rows.map((r) => r.ownerUserId).sort(),
      );
    });
  }

  it("two-owner two-offer supersession closes only X's predecessor while Y's replay preserves Y's root", async () => {
    const f = await createSlackCoreOffers(seed.db);
    const y = await secondOwner(f);
    const offer1 = await f.offer("breakout");
    await f.drain();
    await f.deliver(f.press(offer1, "breakout.open"));
    await f.deliver(f.press(offer1, "breakout.open", undefined, "UOTHER"));
    await f.drain();
    const before = await intents(f);
    const x1 = required(before.find((r) => r.ownerUserId === f.scaffold.userId));
    const y1 = required(before.find((r) => r.ownerUserId === y));
    const offer2 = await f.offer("breakout");
    await f.drain();
    const gate = gateOfferCommit(first, async (db) =>
      Boolean(
        (
          await db
            .select()
            .from(slackBreakoutIntents)
            .where(eq(slackBreakoutIntents.offerId, offer2.id))
        )[0],
      ),
    );
    await race(
      gate,
      (db) => deliver(db, f, f.press(offer2, "breakout.open")),
      (db) => deliver(db, f, f.press(offer1, "breakout.open", undefined, "UOTHER")),
      async () => {
        expect((await channelById(required(x1.channelId))).status).toBe("active");
        expect((await channelById(required(y1.channelId))).status).toBe("active");
      },
    );
    // The newer pending opening must not close a working predecessor before attach succeeds.
    expect((await channelById(required(x1.channelId))).status).toBe("active");
    await f.drain();
    const after = await intents(f);
    expect(after).toHaveLength(3);
    expect(after.find((r) => r.id === x1.id)?.state).toBe("superseded");
    expect((await channelById(required(x1.channelId))).status).toBe("closed");
    expect(after.find((r) => r.id === y1.id)?.state).toBe("attached");
    expect((await channelById(required(y1.channelId))).status).toBe("active");
    expect(after.find((r) => r.offerId === offer2.id)).toMatchObject({
      ownerUserId: f.scaffold.userId,
      state: "attached",
    });
    expect(
      await env.readCommitted(
        "SELECT id FROM integration_outbox WHERE task_id = $1 AND op = 'create_root' AND channel_id IN (SELECT id FROM task_channels WHERE task_id = $1 AND side)",
        [f.task.id],
      ),
    ).toHaveLength(3);
  });

  for (const winner of ["revoke", "attach"] as const) {
    it(`breakout revoke vs later attach (${winner}-first) preserves the newer owner's route and never reopens the closed predecessor`, async () => {
      const f = await createSlackCoreOffers(seed.db);
      const offer1 = await f.offer("breakout");
      await f.drain();
      await f.deliver(f.press(offer1, "breakout.open"));
      await f.drain();
      const old = required((await intents(f))[0]);
      const oldChannel = await channelById(required(old.channelId));
      const offer2 = await f.offer("breakout");
      await f.drain();
      await f.deliver(f.press(offer2, "breakout.open"));
      const next = required((await intents(f)).find((r) => r.offerId === offer2.id));
      const revocation = f.press(old, "breakout.revoke", source(oldChannel));
      const openPass = async (db: AppDb) =>
        runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
      const gate = gateOfferCommit(
        first,
        winner === "revoke" ? intentState(old.id, "revoked") : intentState(next.id, "attached"),
      );
      await race(
        gate,
        (db) => (winner === "revoke" ? deliver(db, f, revocation) : openPass(db)),
        (db) => (winner === "revoke" ? openPass(db) : deliver(db, f, revocation)),
        async () => {
          expect((await channelById(oldChannel.id)).status).toBe("active");
          expect(
            await env.readCommitted("SELECT state FROM slack_breakout_intents WHERE id = $1", [
              next.id,
            ]),
          ).toEqual([{ state: "pending" }]);
        },
      );
      await f.drain();
      expect((await channelById(oldChannel.id)).status).toBe("closed");
      const current = required((await intents(f)).find((r) => r.id === next.id));
      expect(current.state).toBe("attached");
      expect((await channelById(required(current.channelId))).status).toBe("active");
      expect(required((await intents(f)).find((r) => r.id === old.id)).state).toBe(
        winner === "revoke" ? "revoked" : "superseded",
      );
      expect((await channelById(f.channel.id)).status).toBe("active");
    });
  }

  it("a stale Post racing an uncommitted summary revoke cannot resurrect its terminal grant", async () => {
    const f = await summaryFixture();
    const stale = f.press(f.summary, "summary.post", source(f.channel));
    await f.deliver(f.press(f.summary, "summary.post", source(f.channel)));
    await f.drain();
    const posted = required(
      (
        await seed.db
          .select()
          .from(slackChannelOffers)
          .where(eq(slackChannelOffers.id, f.summary.id))
      )[0],
    );
    const gate = gateOfferCommit(first, offerState(posted.id, "revoked"));
    await race(
      gate,
      (db) => deliver(db, f, f.press(posted, "summary.revoke", source(f.channel))),
      (db) => deliver(db, f, stale),
      async () => {
        expect(
          await env.readCommitted(
            "SELECT revoked_at FROM integration_disclosure_grants WHERE id = $1",
            [posted.grantId],
          ),
        ).toEqual([{ revoked_at: null }]);
      },
    );
    await deliver(second.db, f, stale);
    await f.drain();
    const grants = await seed.db
      .select()
      .from(integrationDisclosureGrants)
      .where(eq(integrationDisclosureGrants.taskId, f.task.id));
    expect(grants).toHaveLength(1);
    expect(grants[0]?.revokedAt).not.toBeNull();
    expect(
      (
        await seed.db.select().from(slackChannelOffers).where(eq(slackChannelOffers.id, posted.id))
      )[0]?.state,
    ).toBe("revoked");
    expect(
      await seed.db
        .select()
        .from(slackSummaryDrafts)
        .where(eq(slackSummaryDrafts.offerId, posted.id)),
    ).toHaveLength(1);
  });

  it("a lost breakout root response reconciles the provider marker on a separate worker without creating another root", async () => {
    const f = await createSlackCoreOffers(seed.db);
    const offer = await f.offer("breakout");
    await f.drain();
    await f.deliver(f.press(offer, "breakout.open"));
    const posted = barrier();
    const loseResponse = barrier();
    const original = f.client.chatPostMessage.bind(f.client);
    let lost = false;
    vi.spyOn(f.client, "chatPostMessage").mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!lost && args[0].channel.startsWith("D")) {
        lost = true;
        posted.release();
        await loseResponse.wait;
        throw new Error("process lost breakout root response");
      }
      return result;
    });
    const dispatch = async (db: AppDb) =>
      runSlackCoreJobPass(db, createIntegrationOutboxDispatchJob(db));
    // First pass opens and attaches. The next pass owns the marker-bearing root.
    await dispatch(first.db);
    const pending = dispatch(first.db);
    const observed = Promise.allSettled([pending]);
    try {
      await Promise.race([
        posted.wait,
        pending.then(() => {
          throw new Error("root never reached provider");
        }),
      ]);
      const intent = required((await intents(f))[0]);
      const id = required(intent.channelId);
      expect(
        await env.readCommitted("SELECT status FROM task_channels WHERE id = $1", [id]),
      ).toEqual([{ status: "pending" }]);
      const roots = await env.readCommitted<{ id: string; status: string }>(
        "SELECT id,status FROM integration_outbox WHERE channel_id = $1 AND op = 'create_root'",
        [id],
      );
      expect(roots).toHaveLength(1);
      expect(roots[0]?.status).toBe("sending");
      // A second worker cannot claim an admitted, unexpired send while the remote response is outstanding.
      await runSlackCoreJobPass(second.db, createIntegrationOutboxReconcileJob(second.db));
      loseResponse.release();
      await pending;
      expect(
        await env.readCommitted("SELECT status FROM integration_outbox WHERE id = $1", [
          required(roots[0]).id,
        ]),
      ).toEqual([{ status: "unconfirmed" }]);
      await runSlackCoreJobPass(second.db, createIntegrationOutboxReconcileJob(second.db));
      await f.drain();
      const channel = await channelById(id);
      expect(channel.status).toBe("active");
      expect(channel.coordinates.thread_ts).toEqual(expect.any(String));
      expect(
        await env.readCommitted(
          "SELECT id FROM integration_outbox WHERE channel_id = $1 AND op = 'create_root'",
          [id],
        ),
      ).toEqual([{ id: required(roots[0]).id }]);
      expect(
        f.client
          .callsTo("chat.postMessage")
          .filter((c) => isJsonObject(c.args) && c.args.channel === source(channel).channel),
      ).toHaveLength(1);
    } finally {
      loseResponse.release();
      await observed;
    }
  });

  it("side recipient follows committed agent enqueue intents, not provider completion, replay or automatic posts", async () => {
    const f = await createSlackCoreOffers(seed.db);
    const offer = await f.offer("breakout");
    await f.drain();
    await f.deliver(f.press(offer, "breakout.open"));
    await f.drain();
    const channel = await channelById(required(required((await intents(f))[0]).channelId));
    async function worker(wire: string) {
      return required(
        (
          await seed.db
            .insert(agents)
            .values({
              taskId: f.task.id,
              roleId: f.scaffold.workerRoleId,
              wireName: wire,
              state: "idle",
              runtimeId: f.runtimeId,
              worktreePath: `/test/${wire}`,
              branchName: wire,
              agentConfig: { type: "claude", model: "sonnet" },
            })
            .returning()
        )[0],
      );
    }
    const x = await worker("worker_x"),
      y = await worker("worker_y");
    function post(db: AppDb, agent: typeof agents.$inferSelect, text: string, requestId: string) {
      let handler:
        | ((input: { channel: string; text: string }, extra: never) => Promise<unknown>)
        | undefined;
      const registrar: ToolRegistrar = {
        registerTool(name, _config, fn) {
          if (name === "post_to_channel") handler = fn as never;
        },
      };
      const session = buildMcpSession(
        { ...f.scaffold, taskId: f.task.id, taskNumber: f.task.number },
        "worker",
        { agent },
      );
      registerChannelTools(
        registrar,
        db,
        session,
        async (_name, _input, fn) => okJson((await fn()) as JsonValue),
        async (_name, _input, fn) => okJson((await fn(db)) as JsonValue),
      );
      if (!handler) throw new Error("core post missing");
      return handler({ channel: channel.id, text }, { requestId } as never);
    }
    const remotePostsBeforeIntent = f.client.callsTo("chat.postMessage").length;
    const xRequest = randomUUID();
    const gate = gateOfferCommit(
      first,
      async (db) =>
        (await db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]
          ?.recipientAgentId === x.id,
    );
    await race(
      gate,
      (db) => post(db, x, "x intent", xRequest),
      (db) => post(db, y, "y intent", randomUUID()),
      async () => {
        expect(
          await env.readCommitted("SELECT recipient_agent_id FROM task_channels WHERE id = $1", [
            channel.id,
          ]),
        ).toEqual([{ recipient_agent_id: f.agent.id }]);
      },
    );
    expect((await channelById(channel.id)).recipientAgentId).toBe(y.id);
    expect(f.client.callsTo("chat.postMessage")).toHaveLength(remotePostsBeforeIntent);
    expect(
      await env.readCommitted(
        "SELECT actor->>'agentId' AS agent, status FROM integration_outbox WHERE channel_id = $1 AND payload->>'text' IN ('x intent','y intent') ORDER BY payload->>'text'",
        [channel.id],
      ),
    ).toEqual([
      { agent: String(x.id), status: "pending" },
      { agent: String(y.id), status: "pending" },
    ]);
    await post(first.db, x, "x intent", xRequest);
    await seed.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: f.task.id, channelId: channel.id },
        op: "post",
        payload: { op: "post", text: "automatic system post" },
        actor: { kind: "system" },
        idempotencyKey: randomUUID(),
      }),
    );
    expect((await channelById(channel.id)).recipientAgentId).toBe(y.id);
    expect(
      await env.readCommitted(
        "SELECT id FROM integration_outbox WHERE channel_id = $1 AND payload->>'text' = 'x intent'",
        [channel.id],
      ),
    ).toHaveLength(1);
  });

  for (const ambiguous of [false, true]) {
    it(`held rich unfurl after committed revoke (${ambiguous ? "ambiguous then reconcile" : "confirmed"}) converges to restricted without deleting the human message`, async () => {
      const f = await summaryFixture();
      // Accept an immutable private summary, but keep its ordinary public post unsent.
      // This isolates unfurl cleanup from the independent bot-message delete path.
      await f.deliver(f.press(f.summary, "summary.post", source(f.channel)));
      const grant = required(
        (
          await seed.db
            .select()
            .from(integrationDisclosureGrants)
            .where(eq(integrationDisclosureGrants.taskId, f.task.id))
        )[0],
      );
      const destination = await channelById(required(grant.destinationChannelIds[0]));
      const draft = required(
        (
          await seed.db
            .select()
            .from(slackSummaryDrafts)
            .where(eq(slackSummaryDrafts.id, grant.target.id))
        )[0],
      );
      const url = `https://unc.example/summary/${draft.id}`;
      const messageTs = SLACK_CORE.rootTs;
      const projection = await seed.db.transaction(async (tx) => {
        const row = await persistSlackUnfurlProjection(tx, {
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          taskId: f.task.id,
          accountIntegrationId: f.installation.id,
          bindingId: required(f.binding.bindingId),
          sharerUserId: f.scaffold.userId,
          sharerProviderUserId: SLACK_CORE.humanUserId,
          channel: source(destination).channel,
          messageTs,
          url,
          urlHash: createHash("sha256").update(url).digest("hex"),
          entity: grant.target,
          lifecycleRevision: f.installation.lifecycleRevision,
          accessRevision: required(destination.accessRevision),
          bindingRevision: required(destination.bindingRevision),
          desired: "rich",
          rich: { blocks: [{ type: "section", text: { type: "mrkdwn", text: draft.body } }] },
          restricted: {
            blocks: [
              { type: "section", text: { type: "mrkdwn", text: "Restricted summary preview" } },
            ],
          },
          sourceChannelId: destination.id,
          sourceFingerprint: unfurlSourceFingerprint(destination),
          grantId: grant.id,
          grantGeneration: grant.generation,
          grantChannelId: destination.id,
          cleanup: false,
        });
        await recordDisclosureUnfurl(tx, {
          grantId: grant.id,
          generation: grant.generation,
          ref: {
            projectionId: row.id,
            channelId: destination.id,
            providerMessageId: messageTs,
            url,
          },
        });
        return row;
      });
      const job = createIntegrationOutboxDispatchJob(first.db);
      const claimed = required(
        (await job.claim(seed.db, { limit: 100 })).find(
          (op) =>
            "op" in op.payload &&
            op.payload.op === "unfurl" &&
            op.payload.projectionId === projection.id,
        ),
      );
      const reached = barrier(),
        finish = barrier();
      const write = f.client.chatUnfurl.bind(f.client);
      let remote: SlackUnfurlMap | null = null;
      let hold = true;
      vi.spyOn(f.client, "chatUnfurl").mockImplementation(async (...args) => {
        const firstWrite = hold;
        if (hold) {
          hold = false;
          reached.release();
          await finish.wait;
        }
        const result = await write(...args);
        remote = args[0].unfurls;
        if (firstWrite && ambiguous) throw new Error("response lost after rich unfurl write");
        return result;
      });
      const deleteCount = f.client.callsTo("chat.delete").length;
      const before = await deadlockCount(env, [first, second]);
      const sending = job.run(claimed);
      const observed = Promise.allSettled([sending]);
      const revokeGate = gateOfferCommit(second, async (db) =>
        Boolean(
          (
            await db
              .select()
              .from(integrationDisclosureGrants)
              .where(eq(integrationDisclosureGrants.id, grant.id))
          )[0]?.revokedAt,
        ),
      );
      let revoking: Promise<unknown> | undefined;
      const drainUnfurls = async (db: AppDb) => {
        const dispatch = createIntegrationOutboxDispatchJob(db);
        for (let pass = 0; pass < 6; pass++) {
          for (const op of await dispatch.claim(db, { limit: 100 })) {
            if (!("op" in op.payload) || op.payload.op !== "unfurl") continue;
            const outcome = await dispatch.run(op);
            await dispatch.complete(op, outcome);
          }
        }
      };
      const currentProjection = () =>
        env.readCommitted<{
          desired: string;
          generation: number;
          settled_generation: number;
          rich: JsonObject | null;
        }>(
          "SELECT desired,generation,settled_generation,rich FROM slack_unfurl_projections WHERE id = $1",
          [projection.id],
        );
      try {
        await Promise.race([
          reached.wait,
          sending.then(() => {
            throw new Error("rich unfurl never reached provider");
          }),
        ]);
        await assertSessionConnectionFree(first);
        revoking = revokeGate.db.transaction((tx) =>
          revokeDisclosureGrant(tx, {
            grantId: grant.id,
            generation: grant.generation,
            ownerUserId: grant.ownerUserId,
          }),
        );
        const revokeObserved = Promise.allSettled([revoking]);
        await Promise.race([
          revokeGate.bodyDone,
          revoking.then(() => {
            throw new Error("revoke missed commit gate");
          }),
        ]);
        expect(await currentProjection()).toMatchObject([
          { desired: "rich", generation: projection.generation },
        ]);
        expect(
          await env.readCommitted(
            "SELECT revoked_at FROM integration_disclosure_grants WHERE id = $1",
            [grant.id],
          ),
        ).toEqual([{ revoked_at: null }]);
        revokeGate.commit();
        await revoking;
        await revokeObserved;
        expect((await currentProjection())[0]?.desired).toBe("restricted");
        expect(
          (
            await seed.db
              .select()
              .from(integrationDisclosureGrants)
              .where(eq(integrationDisclosureGrants.id, grant.id))
          )[0]?.revokedAt,
        ).not.toBeNull();
        await drainUnfurls(second.db);
        expect(JSON.stringify(remote)).toContain("Restricted summary preview");
        // The late rich success can overwrite an already-applied restricted decoration.
        finish.release();
        await sending;
        expect(JSON.stringify(remote)).toContain("Original approved summary");
        const [late] = await seed.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, claimed.id));
        expect(late?.status).toBe(ambiguous ? "unconfirmed" : "sent");
        if (ambiguous)
          await runSlackCoreJobPass(second.db, createIntegrationOutboxReconcileJob(second.db));
        await drainUnfurls(second.db);
        const current = required((await currentProjection())[0]);
        expect(current.desired).toBe("restricted");
        expect(current.rich).toBeNull();
        expect(current.generation).toBeGreaterThan(projection.generation);
        expect(current.settled_generation).toBe(current.generation);
        expect(JSON.stringify(remote)).toContain("Restricted summary preview");
        expect(JSON.stringify(remote)).not.toContain("Original approved summary");
        expect(f.client.callsTo("chat.unfurl").at(-1)?.args).toMatchObject({
          channel: source(destination).channel,
          ts: messageTs,
        });
        expect(f.client.callsTo("chat.delete")).toHaveLength(deleteCount);
        expect(await deadlockCount(env, [first, second])).toBe(before);
      } finally {
        revokeGate.commit();
        finish.release();
        await Promise.allSettled([sending, ...(revoking ? [revoking] : [])]);
        await observed;
      }
    });
  }
});

describePostgres("Web question answer and pending takeover race", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "web-question-takeover", schema: { kind: "app" } });
    [seed, first, second] = await Promise.all([
      env.session("question fixtures"),
      env.session("pending takeover"),
      env.session("web question answer"),
    ]);
    setTestDb(seed.db);
  }, 180_000);
  afterEach(() => {
    vi.restoreAllMocks();
    setSlackRoutingClientFactory();
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  it("a takeover after web validation refuses the stale answer without publishing or replacing accepted bytes", async () => {
    const f = await uiQuestionFixtureOnDb(seed.db);
    const state = required(await resolveTaskState(seed.db, f.s.taskId));
    const action = required(
      state.availableActions.find(
        (row) => row.kind === "answer_question" && row.ownerId === f.todoId,
      ),
    );
    const command = { commandId: randomUUID(), action };
    const validated = barrier();
    const resumeAnswer = barrier();
    const answering = runBrowserQuestionAction(
      second.db,
      {
        taskId: f.s.taskId,
        todoSeq: (await f.todo()).seq,
        command,
        afterValidationBeforeClaim: async () => {
          validated.release();
          await resumeAnswer.wait;
        },
      },
      (guard) =>
        answerQuestionAsUser(second.db, {
          taskId: f.s.taskId,
          todoId: f.todoId,
          userId: f.s.userId,
          userWire: "user_testuser",
          answers: ["Stale web replacement"],
          browserAction: { ...guard, command },
        }),
    );
    const answerObserved = Promise.allSettled([answering]);
    const holdTodo = await env.session("todo stamp contention");
    let taking: Promise<void> | undefined;
    let gate: CommitGate | undefined;
    try {
      await validated.wait;
      const humanAt = new Date("2026-01-02T03:04:05Z");
      const initial = await seedLegacyPendingAnswer(seed.db, {
        todoId: f.todoId,
        answers: ["Accepted stored answer"],
        byUserId: f.s.userId,
        byUserName: "user_testuser",
        submittedAt: humanAt,
      });
      const stamp = humanAt.getTime() + 60000;
      gate = gateOfferCommit(
        first,
        async (db) =>
          (await db.select().from(todos).where(eq(todos.id, f.todoId)))[0]?.pendingAnswer
            ?.submittedAtMs === stamp,
      );
      const before = await deadlockCount(env, [first, second]);
      await holdTodo.query("BEGIN");
      await holdTodo.query("SELECT id FROM todos WHERE id = $1 FOR UPDATE", [f.todoId]);
      taking = restampLegacyPendingAnswer(gate.db, {
        taskId: f.s.taskId,
        todoId: f.todoId,
        observedAtMs: initial.submittedAtMs,
        stamp,
      });
      const takingObserved = Promise.allSettled([taking]);
      await expectRowLockWait(
        env,
        first,
        holdTodo,
        { table: "todos", ids: [f.todoId] },
        { operation: taking },
      );
      expect(
        await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          f.s.taskId,
        ]),
      ).toBe("locked");
      await holdTodo.query("ROLLBACK");
      await Promise.race([
        gate.bodyDone,
        taking.then(() => {
          throw new Error("takeover missed commit gate");
        }),
      ]);
      resumeAnswer.release();
      await expectRowLockWait(
        env,
        second,
        first,
        { table: "tasks", ids: [f.s.taskId] },
        { operation: answering },
      );
      expect((await f.todo()).pendingAnswer?.submittedAtMs).toBe(initial.submittedAtMs);
      gate.commit();
      await takingObserved;
      const [answer] = await answerObserved;
      expect(answer.status).toBe("rejected");
      expect(await f.todo()).toMatchObject({
        completed: false,
        resolution: null,
        pendingAnswer: {
          submittedAtMs: stamp,
          humanSubmittedAtMs: humanAt.getTime(),
          answers: ["Accepted stored answer"],
        },
      });
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.todoId)),
      ).toEqual([]);
      expect(
        await seed.db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.taskId, f.s.taskId)),
      ).toEqual([]);
      expect(await deadlockCount(env, [first, second])).toBe(before);
    } finally {
      resumeAnswer.release();
      await holdTodo.end();
      gate?.commit();
      await Promise.allSettled([answering, ...(taking ? [taking] : [])]);
      f.cleanup();
    }
  });
});
