import { formatTaskRef } from "@/lib/unc-ref";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { childStatusEffects, scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import * as dueClock from "@/server/scheduler/due-work-time";
import { parseSlackCapabilityValue } from "@/server/integrations/slack/press-normalize";
import { verifyCapabilityTarget } from "@/server/integrations/routing/capabilities";
import { SlackApiError } from "@/server/integrations/slack/client";
import {
  mintSlackReviewCapability,
  readSlackReviewCapabilityView,
} from "@/server/integrations/slack/review-capability";
import { getCapabilityHandler } from "@/server/integrations/routing/registry";
import { createIntegrationOutboxReconcileJob } from "@/server/integrations/outbound/processor";
import { handleSlackDmChildInteractivity } from "@/server/integrations/slack/dm-child-interactivity";
import { signResultCardAction } from "@/server/integrations/slack/result-card-token";
import { randomUUID } from "node:crypto";
import { flushBackgroundWork } from "@/server/engine/background";
import { drainLaneTestHooks } from "@/server/engine/pending-input-drain-lanes";
import { resultAcceptanceRefusalWarning } from "@/lib/result-acceptance-refusal";
import { ResultAcceptanceRefusedError } from "@/server/engine/results/acceptance-refusal-error";
import {
  resultAcceptanceRefusalTestHooks,
  slackResultAcceptanceRefusalReason,
} from "@/server/engine/results/acceptance-refusal";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, jsonValueSchema, type JsonObject } from "@/lib/json-value";
import {
  agents,
  artifacts,
  documentProposals,
  events,
  resultItems,
  pendingAgentInputs,
  integrationInbox,
  integrationReceipts,
  resultReviews,
  resultAttemptMemberApprovals,
  resultAttempts,
  slackResultCardProjections,
  integrationOutbox,
  integrationDisclosureGrants,
  taskAttachments,
  taskChannels,
  tasks,
  taskResults,
  projectLoops,
  projectWebhookDestinations,
  projectLoopRevisions,
} from "@/server/db/schema";
import type { ChannelSpec, LoopCreateRevisionConfig } from "@/server/db/json-types";
import { seedProviderDocumentBinding } from "../helpers/provider";
import { channelLogicalKey } from "@/server/integrations/routing/channel-identity";
import { bumpResultCards, requestResultCardDeletion } from "@/server/db/result-card-bumps";
import {
  normalizeSlackPress,
  slackCapabilityActionId,
  slackCapabilityValue,
} from "@/server/integrations/slack/press-normalize";
import { processSlackPressInline } from "@/server/integrations/slack/press-response";
import {
  admitInboxOccurrence,
  prepareInboxAdmissionAccount,
} from "@/server/integrations/routing/admission";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { resultCardActions } from "@/server/integrations/slack/result-card-action-registry";
import { loadResultCardProjectionView } from "@/server/integrations/slack/result-card-projections";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  createFakeSlackClient,
  resultCardStatusOf,
  type FakeSlackOptions,
  type FakeSlackClient,
} from "../helpers/fake-slack";
import {
  seedSlackReviewFixture,
  runCoreResultCardPass,
  REVIEWER_SLACK_USER,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";

let cleanup: (() => Promise<void>) | undefined;
const originalOrigin = process.env.UNC_PUBLIC_URL;
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup?.();
  cleanup = undefined;
  setSlackRoutingClientFactory();
  if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
  else process.env.UNC_PUBLIC_URL = originalOrigin;
});
const CHANNEL = "C_REVIEW";
const THREAD = "1700000000.000001";
const RESPONSE = "https://hooks.slack.com/actions/T1/1/result";

async function setup(
  options: {
    provider?: boolean;
    proposal?: boolean;
    privateOrigin?: boolean;
    fake?: FakeSlackOptions;
  } = {},
) {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const fixture = await seedSlackReviewFixture(db, options);
  const fake = createFakeSlackClient({
    trackPostedMessages: true,
    members: { [CHANNEL]: [REVIEWER_SLACK_USER, "UOUTSIDER"] },
    authTest: { user_id: fixture.slack.integration.botUserId, team_id: "T1" },
    ...options.fake,
    users: {
      [REVIEWER_SLACK_USER]: { id: REVIEWER_SLACK_USER, team_id: "T1", name: "reviewer" },
      UOUTSIDER: { id: "UOUTSIDER", team_id: "T1", name: "outsider" },
      ...options.fake?.users,
    },
  });
  setSlackRoutingClientFactory(() => fake);
  const deliver = async (payload: JsonObject) => {
    const normalized = normalizeSlackPress(fixture.slack.integration, payload);
    if (!normalized) return;
    const after: (() => Promise<void>)[] = [];
    await processSlackPressInline(db, fixture.slack.integration, normalized, {
      clientFactory: () => fake,
      budgetMs: 20_000,
      after: (work) => {
        after.push(work);
      },
    });
    for (const work of after) await work();
  };
  return { db, fixture, fake, deliver };
}
function value(f: SlackReviewFixture, kind = "result.accept") {
  return slackCapabilityValue({
    kind,
    targetId: f.card.id,
    taskId: f.task.taskId,
    generation: f.card.generation,
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
}
function press(
  f: SlackReviewFixture,
  kind = "result.accept",
  options: { value?: string; user?: string; response?: boolean } = {},
): JsonObject {
  return {
    type: "block_actions",
    user: { id: options.user ?? REVIEWER_SLACK_USER },
    trigger_id: randomUUID(),
    channel: { id: f.privateOrigin ? "D_REVIEW" : CHANNEL },
    message: { ts: "1700000001.000001", thread_ts: THREAD },
    ...(options.response !== false ? { response_url: RESPONSE } : {}),
    actions: [
      {
        action_id: slackCapabilityActionId(kind),
        action_ts: randomUUID(),
        value: options.value ?? value(f, kind),
      },
    ],
  };
}
function submission(fake: FakeSlackClient, feedback: string): JsonObject {
  const opened = fake.callsTo("views.open").at(-1)?.args;
  const candidate = opened && isJsonObject(opened) ? (opened.view ?? null) : null;
  const view = isJsonObject(candidate) ? candidate : null;
  if (!view || typeof view.private_metadata !== "string") throw new Error("modal missing");
  return {
    type: "view_submission",
    user: { id: REVIEWER_SLACK_USER },
    trigger_id: randomUUID(),
    view: {
      id: "VRESULT",
      hash: randomUUID(),
      private_metadata: view.private_metadata,
      state: { values: { feedback: { feedback: { value: feedback } } } },
    },
  };
}
function reviews(db: TestDb, fixture: SlackReviewFixture) {
  return db
    .select()
    .from(resultReviews)
    .where(eq(resultReviews.attemptId, fixture.submitted.attemptId));
}
function texts(fake: FakeSlackClient) {
  return [...fake.callsTo("response_url"), ...fake.callsTo("chat.postEphemeral")].map((call) =>
    isJsonObject(call.args) ? call.args.text : null,
  );
}
async function drain(db: TestDb) {
  for (let i = 0; i < 8; i += 1) await runCoreResultCardPass(db);
}

describe("core Result card capability buttons", () => {
  it("routes a signed Approve action to exact-attempt approval and refreshes the card without acceptance", async () => {
    const f = await setup();
    const goal = await scaffoldTask(f.db, {
      accountId: f.fixture.task.accountId,
      userId: f.fixture.task.userId,
      taskNumber: 2,
      withWorker: false,
    });
    await updateTaskPolicy(f.db, goal.taskId, {
      projectId: f.fixture.task.projectId,
      kind: "goal",
    });
    await updateTaskPolicy(f.db, f.fixture.task.taskId, {
      parentTaskId: goal.taskId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
      userManaged: true,
    });
    const view = await loadResultCardProjectionView(f.db, f.fixture.card);
    if (!view) throw new Error("missing card");
    const rendered = resultCardActions({
      view,
      taskId: f.fixture.task.taskId,
      generation: f.fixture.card.generation,
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(JSON.stringify(rendered)).toContain('"text":"Approve"');
    expect(JSON.stringify(rendered)).not.toContain('"text":"Publish"');
    expect(JSON.stringify(rendered)).toContain('"text":"Request changes"');
    expect(JSON.stringify(rendered)).not.toContain('"text":"Accept"');
    expect(JSON.stringify(rendered)).not.toContain('"text":"Merge"');
    await drain(f.db);
    await f.deliver(press(f.fixture, "result.approve"));
    await f.deliver(press(f.fixture, "result.approve"));
    expect(await f.db.select().from(resultAttemptMemberApprovals)).toEqual([
      expect.objectContaining({
        taskId: f.fixture.task.taskId,
        attemptId: f.fixture.card.attemptId,
      }),
    ]);
    expect(await childStatusEffects(f.db, f.fixture.task.taskId)).toEqual([
      expect.objectContaining({ status: "member_approved" }),
    ]);
    const outcomes = await f.db
      .select({ result: integrationReceipts.actionResult })
      .from(integrationReceipts);
    expect(outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ result: { outcome: "approved", replayed: false } }),
      ]),
    );
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(
      (
        await f.db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, f.fixture.card.attemptId))
      )[0]?.state,
    ).toBe("submitted");
    expect(await loadResultCardProjectionView(f.db, f.fixture.card)).toMatchObject({
      status: "approved_awaiting_goal",
      acceptedBy: null,
    });
    await drain(f.db);
    const writes = f.fake
      .callsTo("chat.update")
      .filter((call) => isJsonObject(call.args) && Array.isArray(call.args.entities));
    expect(resultCardStatusOf(writes.at(-1))).toBe("Approved — awaiting goal integration");

    const staleApprove = press(f.fixture, "result.approve");
    const [currentCard] = await f.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    if (!currentCard) throw new Error("approved Result card missing");
    f.fixture.card = { ...currentCard, frozenTaskRefId: currentCard.channelId };
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    await f.deliver(submission(f.fake, "Please revise the child evidence."));
    const resubmitted = await commitResultSubmission(f.db, {
      taskId: f.fixture.task.taskId,
      projectId: f.fixture.task.projectId,
      coordinatorAgentId: f.fixture.task.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      repository: null,
      request: {
        commandId: "managed-child-resubmission",
        summary: "Revised child evidence",
        include: [f.fixture.current.resultRef],
      },
    });
    expect(resubmitted.attemptId).not.toBe(f.fixture.card.attemptId);
    const [next] = await f.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.attemptId, resubmitted.attemptId));
    if (!next) throw new Error("resubmitted Result card missing");
    const nextView = await loadResultCardProjectionView(f.db, next);
    if (!nextView) throw new Error("resubmitted Result view missing");
    expect(nextView).toMatchObject({
      status: "ready_for_review",
      canMemberApprove: true,
      acceptedBy: null,
    });
    const nextActions = JSON.stringify(
      resultCardActions({
        view: nextView,
        taskId: f.fixture.task.taskId,
        generation: next.generation,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );
    expect(nextActions).toContain('"text":"Approve"');
    expect(nextActions).not.toContain('"text":"Accept"');
    expect(nextActions).not.toContain('"text":"Publish"');
    await f.deliver(staleApprove);
    expect(await f.db.select().from(resultAttemptMemberApprovals)).toHaveLength(1);
    await drain(f.db);
    const refreshed = f.fake
      .callsTo("chat.update")
      .filter((call) => isJsonObject(call.args) && Array.isArray(call.args.entities));
    expect(resultCardStatusOf(refreshed.at(-1))).not.toBe("Approved — awaiting goal integration");
    await f.deliver(
      press({ ...f.fixture, card: { ...next, frozenTaskRefId: next.channelId } }, "result.approve"),
    );
    expect(
      await f.db
        .select()
        .from(resultAttemptMemberApprovals)
        .where(eq(resultAttemptMemberApprovals.attemptId, resubmitted.attemptId)),
    ).toHaveLength(1);
  });

  it.each([true, false])(
    "accepts as the current linked member with proposals=%s",
    async (proposal) => {
      const f = await setup({ proposal });
      await f.deliver(press(f.fixture));
      expect(await reviews(f.db, f.fixture)).toMatchObject([
        {
          decision: "accept",
          state: "committed",
          actorUserId: f.fixture.task.userId,
          documentPublication: null,
        },
      ]);
      expect(texts(f.fake)).toContain("Action applied.");
    },
  );
  it("renders Request changes and Publish with library-only acceptance in overflow", async () => {
    const f = await setup();
    const view = await loadResultCardProjectionView(f.db, f.fixture.card);
    if (!view) throw new Error("view missing");
    const actions = resultCardActions({
      view,
      taskId: f.fixture.task.taskId,
      generation: f.fixture.card.generation,
      expiresAt: new Date(Date.now() + 600_000),
    });
    expect(actions?.primary_actions?.map((action) => action.action_id)).toEqual([
      "unc_capability:result.request_changes_open",
      "unc_capability:result.publish",
    ]);
    expect(actions?.overflow_actions?.map((action) => action.action_id)).toEqual([
      "unc_capability:result.accept",
    ]);
    await f.deliver(press(f.fixture, "result.publish"));
    expect(await reviews(f.db, f.fixture)).toEqual([]);

    // A document bound to an imported Canvas publishes for no member: the card
    // drops Publish and Accept is the plain decision again.
    const [proposal] = await f.db
      .select({ documentId: documentProposals.documentId })
      .from(documentProposals)
      .where(eq(documentProposals.taskId, f.fixture.task.taskId));
    if (!proposal?.documentId) throw new Error("proposal document missing");
    await seedProviderDocumentBinding(f.db, {
      integration: f.fixture.slack.integration,
      projectId: f.fixture.task.projectId,
      projectIntegrationId: f.fixture.slack.binding.id,
      documentId: proposal.documentId,
      externalId: "F_IMPORTED_CANVAS",
      binding: { state: "live", origin: "imported" },
    });
    const imported = await loadResultCardProjectionView(f.db, f.fixture.card);
    if (!imported) throw new Error("view missing");
    expect(imported).toMatchObject({ memberAcceptAvailable: true, memberPublishAvailable: false });
    const importedActions = resultCardActions({
      view: imported,
      taskId: f.fixture.task.taskId,
      generation: f.fixture.card.generation,
      expiresAt: new Date(Date.now() + 600_000),
    });
    expect(importedActions?.primary_actions?.map((action) => action.text)).toEqual([
      "Request changes",
      "Accept",
    ]);
    expect(importedActions?.overflow_actions).toBeUndefined();
  });
  it("shows Applying changes while a provider application is pending", async () => {
    const f = await setup({ provider: true });
    await drain(f.db);
    await f.deliver(press(f.fixture));
    await drain(f.db);
    const rich = f.fake
      .callsTo("chat.update")
      .filter((call) => isJsonObject(call.args) && Array.isArray(call.args.entities));
    expect(resultCardStatusOf(rich.at(-1))).toBe("Applying changes");
    expect(await reviews(f.db, f.fixture)).toMatchObject([
      { state: "pending", actorUserId: f.fixture.task.userId },
    ]);
  });
  it("refuses tampered MACs and never dispatches legacy tokens", async () => {
    const f = await setup();
    const genuine = value(f.fixture);
    const decoded = Buffer.from(genuine.slice("unc.press.v1.".length), "base64url").toString();
    const tampered =
      "unc.press.v1." +
      Buffer.from(decoded.replace('"signature":"v1.', '"signature":"v1.X')).toString("base64url");
    await f.deliver(press(f.fixture, "result.accept", { value: tampered }));
    await f.deliver(press(f.fixture, "result.accept", { value: "unc.result-card.legacy" }));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
  });
  it("uses the signed kind rather than an untrusted action label", async () => {
    const f = await setup();
    await f.deliver(
      press(f.fixture, "result.accept", { value: value(f.fixture, "result.request_changes_open") }),
    );
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(f.fake.callsTo("views.open")).toHaveLength(1);
  });
  it("replays an applied press once and shows the replay result", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture));
    await f.deliver(press(f.fixture));
    expect(await reviews(f.db, f.fixture)).toHaveLength(1);
    expect(texts(f.fake)).toContain("This action has already been applied.");
  });
  it("refuses a stale generation after an independent decision", async () => {
    const f = await setup();
    await f.db
      .update(slackResultCardProjections)
      .set({ generation: f.fixture.card.generation + 1 })
      .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    await f.deliver(press(f.fixture));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(texts(f.fake)[0]).toContain("no longer available");
  });
  it("refuses deleted cards and a copied token in another channel", async () => {
    const f = await setup();
    const copied = press(f.fixture);
    copied.channel = { id: "C_OTHER" };
    await f.deliver(copied);
    await f.db
      .update(slackResultCardProjections)
      .set({ desiredDeleted: true })
      .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    await f.deliver(press(f.fixture));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
  });
  it("refuses an unmapped presser without any lifecycle mutation", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture, "result.accept", { user: "UOUTSIDER" }));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(texts(f.fake)[0]).toContain("permission");
  });
  it("uses sender-only ephemeral feedback without a response URL", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture, "result.accept", { response: false }));
    expect(f.fake.callsTo("chat.postEphemeral")[0]?.args).toMatchObject({
      channel: CHANNEL,
      user: REVIEWER_SLACK_USER,
      text: "Action applied.",
    });
  });
  it("re-presents an opener and submits typed feedback through an independent capability", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    expect(f.fake.callsTo("views.open")).toHaveLength(2);
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    await f.deliver(submission(f.fake, "Please improve the evidence."));
    expect(await reviews(f.db, f.fixture)).toMatchObject([
      {
        decision: "changes_requested",
        feedback: "Please improve the evidence.",
        actorUserId: f.fixture.task.userId,
      },
    ]);
  });
  it.each([false, true])(
    "reopens a cancelled Request changes form after 20 minutes with fresh submission authority, exact occurrence=%s",
    async (exact) => {
      const f = await setup();
      const handler = getCapabilityHandler("result.request_changes_open");
      if (!handler) throw new Error("opener missing");
      const execute = vi.spyOn(handler, "execute");
      const render = vi.spyOn(handler, "replayResult");
      const opener = press(f.fixture, "result.request_changes_open");
      await f.deliver(opener);
      const target = () => {
        const payload = submission(f.fake, "Please refine the result.");
        const view = payload.view ?? null;
        if (!isJsonObject(view) || typeof view.private_metadata !== "string")
          throw new Error("missing modal");
        const metadata = jsonValueSchema.parse(JSON.parse(view.private_metadata));
        if (!isJsonObject(metadata) || typeof metadata.capability !== "string")
          throw new Error("missing capability");
        const token = parseSlackCapabilityValue(metadata.capability);
        if (!token) throw new Error("invalid token");
        return token;
      };
      const original = target();
      await f.deliver(press(f.fixture, "result.request_changes_open", { user: "UOUTSIDER" }));
      expect(f.fake.callsTo("views.open")).toHaveLength(1);
      expect(render).not.toHaveBeenCalled();
      expect(await reviews(f.db, f.fixture)).toHaveLength(0);
      const later = new Date(Date.now() + 20 * 60000);
      expect(verifyCapabilityTarget(original, later)).toBe(false);
      vi.spyOn(dueClock, "dueWorkTime").mockResolvedValue(later);
      await f.deliver(exact ? opener : press(f.fixture, "result.request_changes_open"));
      expect(f.fake.callsTo("views.open")).toHaveLength(2);
      expect(verifyCapabilityTarget(target(), later)).toBe(true);
      expect(target()).toMatchObject({
        kind: original.kind,
        taskId: original.taskId,
        generation: original.generation,
        targetId: original.targetId,
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(render).toHaveBeenCalledTimes(1);
      expect(await reviews(f.db, f.fixture)).toHaveLength(0);
      const answer = submission(f.fake, "Please refine the result.");
      await f.deliver(answer);
      await f.deliver(answer);
      expect(await reviews(f.db, f.fixture)).toMatchObject([{ decision: "changes_requested" }]);
      await f.db
        .update(slackResultCardProjections)
        .set({ generation: f.fixture.card.generation + 1 })
        .where(eq(slackResultCardProjections.id, f.fixture.card.id));
      await f.deliver(press(f.fixture, "result.request_changes_open"));
      expect(f.fake.callsTo("views.open")).toHaveLength(2);
      expect(render).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );
  it("pins only typed Result feedback and does not add grants on replay", async () => {
    const f = await setup();
    const opts = { accountId: f.fixture.task.accountId, userId: f.fixture.task.userId };
    const source = await scaffoldTask(f.db, opts);
    const quoted = await scaffoldTask(f.db, opts);
    const ref = formatTaskRef(source.projectSlug, source.taskNumber);
    const quoteRef = formatTaskRef(quoted.projectSlug, quoted.taskNumber);
    const pins = () =>
      f.db
        .select()
        .from(taskAttachments)
        .where(
          and(eq(taskAttachments.taskId, f.fixture.task.taskId), eq(taskAttachments.kind, "task")),
        );

    await f.deliver(press(f.fixture, "result.request_changes_open"));
    expect(await pins()).toEqual([]);
    const answer = submission(f.fake, `Compare ${ref}.\n> ${quoteRef}`);
    await f.deliver(answer);
    await f.deliver(answer);

    expect(await reviews(f.db, f.fixture)).toMatchObject([{ decision: "changes_requested" }]);
    expect(await pins()).toEqual([
      expect.objectContaining({
        kind: "task",
        retentionSourceTaskId: source.taskId,
        independent: true,
        setup: false,
      }),
    ]);
  });

  it("refuses a modal submitted after its generation changes", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    await f.db
      .update(slackResultCardProjections)
      .set({ generation: f.fixture.card.generation + 1 })
      .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    const ref = formatTaskRef(f.fixture.task.projectSlug, f.fixture.task.taskNumber);
    await f.deliver(submission(f.fake, `Stale feedback citing ${ref}`));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(
      await f.db.select().from(taskAttachments).where(eq(taskAttachments.kind, "task")),
    ).toEqual([]);
  });
  it("makes prevalidation refusal visible without admitting the modal or changing the Result", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    const before = await f.db.select().from(integrationInbox);
    vi.spyOn(resultChangesHandler(), "prevalidate").mockRejectedValueOnce(
      new Error("private database parameters"),
    );
    await f.deliver(submission(f.fake, "Not admitted"));
    expect(await f.db.select().from(integrationInbox)).toHaveLength(before.length);
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(texts(f.fake).at(-1)).toContain("no longer available");
    expect(JSON.stringify(texts(f.fake))).not.toContain("private database");
  });
  it("rechecks state after successful prevalidation", async () => {
    const f = await setup();
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    vi.spyOn(resultChangesHandler(), "prevalidate").mockImplementationOnce(async () => {
      await f.db
        .update(slackResultCardProjections)
        .set({ generation: f.fixture.card.generation + 1 })
        .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    });
    await f.deliver(submission(f.fake, "Passed ingress only"));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
  });
  it("shows retry guidance if a transient modal cannot open", async () => {
    const f = await setup({ fake: { viewsOpenError: "expired_trigger_id" } });
    await f.deliver(press(f.fixture, "result.request_changes_open"));
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(texts(f.fake).at(-1)).toContain("Press again to retry");
  });
  it("starts the unlinked identity flow through the allowlisted bridge without reaching mixed legacy decisions", async () => {
    const f = await setup({
      fake: { users: { UOUTSIDER: { id: "UOUTSIDER", team_id: "T1", name: "outsider" } } },
    });
    const link = signResultCardAction({
      cardId: f.fixture.card.id,
      attemptId: f.fixture.card.attemptId,
      refId: f.fixture.card.channelId,
      action: "link",
    });
    const payload = press(f.fixture, "result.accept", { user: "UOUTSIDER" });
    payload.actions = [
      // A retired decision control: the server no longer signs these.
      { action_id: "result_card_accept", value: "slack-result-card:retired-accept" },
      { action_id: "result_card_link", value: link },
    ];
    await handleSlackDmChildInteractivity(
      { db: f.db, clientFactory: () => f.fake },
      { integration: f.fixture.slack.integration, payload },
    );
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(f.fake.callsTo("users.info")).toHaveLength(1);
    expect(
      texts(f.fake).some(
        (text) => typeof text === "string" && text.includes("No task action has been taken"),
      ),
    ).toBe(true);
  });
  it.each(["malformed", "retired"])(
    "visibly refuses %s identity-link controls without consulting the legacy card table",
    async (kind) => {
      const f = await setup();
      const token =
        kind === "malformed"
          ? "invalid-link"
          : signResultCardAction({
              cardId: "01LEGACYRESULTCARD",
              attemptId: f.fixture.submitted.attemptId,
              refId: "01LEGACYREF",
              action: "link",
            });
      const payload = press(f.fixture);
      payload.actions = [{ action_id: "result_card_link", value: token }];
      await handleSlackDmChildInteractivity(
        { db: f.db, clientFactory: () => f.fake },
        { integration: f.fixture.slack.integration, payload },
      );
      expect(texts(f.fake).at(-1)).toContain("no longer available");
      expect(await reviews(f.db, f.fixture)).toEqual([]);
    },
  );

  it("keeps the bridge's self-serve-disabled guidance sender-only", async () => {
    const f = await setup();
    const { slackInstallationSecrets } = await import("@/server/db/schema");
    await f.db
      .update(slackInstallationSecrets)
      .set({ selfServeClaimEnabled: false })
      .where(eq(slackInstallationSecrets.accountIntegrationId, f.fixture.slack.integration.id));
    const payload = press(f.fixture, "result.accept", { user: "UOUTSIDER", response: false });
    payload.actions = [
      {
        action_id: "result_card_link",
        value: signResultCardAction({
          cardId: f.fixture.card.id,
          attemptId: f.fixture.card.attemptId,
          refId: f.fixture.card.channelId,
          action: "link",
        }),
      },
    ];
    await handleSlackDmChildInteractivity(
      { db: f.db, clientFactory: () => f.fake },
      { integration: f.fixture.slack.integration, payload },
    );
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(f.fake.callsTo("chat.postEphemeral")[0]?.args).toMatchObject({
      channel: CHANNEL,
      user: "UOUTSIDER",
    });
    expect(JSON.stringify(texts(f.fake))).toMatch(/Self-service linking is turned off/);
  });
});

describe("refused Result card acceptance", () => {
  const WORKERS_NUDGED = resultAcceptanceRefusalWarning("workers_unstopped", "nudged");
  const NUDGE_KIND = "result_accept_workers_unstopped_nudge";

  async function addWorker(db: TestDb, f: SlackReviewFixture) {
    await db.insert(agents).values({
      taskId: f.task.taskId,
      roleId: f.task.workerRoleId,
      state: "idle",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/wt-card-worker",
      branchName: "card-worker",
      wireName: "card-worker",
      instanceIndex: 2,
    });
  }
  async function nudges(db: TestDb, f: SlackReviewFixture) {
    await flushBackgroundWork();
    return db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(eq(pendingAgentInputs.taskId, f.task.taskId), eq(pendingAgentInputs.kind, NUDGE_KIND)),
      );
  }

  it("replies with the warning, nudges once per undelivered nudge and replays a redelivered press", async () => {
    const f = await setup();
    await addWorker(f.db, f.fixture);
    const first = press(f.fixture);
    await f.deliver(first);
    expect(texts(f.fake)).toEqual([WORKERS_NUDGED]);
    expect(await reviews(f.db, f.fixture)).toEqual([]);
    expect(await nudges(f.db, f.fixture)).toHaveLength(1);
    expect(
      (await f.db.select({ reason: integrationReceipts.reason }).from(integrationReceipts)).map(
        (row) => row.reason,
      ),
    ).toContain("result_accept:workers_unstopped:nudged");

    // A second press while the nudge waits, and a redelivery of the first.
    await f.deliver(press(f.fixture));
    await f.deliver(first);
    expect(texts(f.fake)).toEqual([WORKERS_NUDGED, WORKERS_NUDGED, WORKERS_NUDGED]);
    expect(await nudges(f.db, f.fixture)).toHaveLength(1);
  });

  it("answers a reprocessed press from its receipt without a second nudge", async () => {
    const f = await setup();
    await addWorker(f.db, f.fixture);
    const refusal = new ResultAcceptanceRefusedError("refused", {
      cause: "workers_unstopped",
      taskId: f.fixture.task.taskId,
      attemptId: f.fixture.submitted.attemptId,
    });
    const occurrence = {
      accountId: f.fixture.task.accountId,
      provider: "slack",
      occurrenceId: "o-1",
    };
    expect(await slackResultAcceptanceRefusalReason(f.db, refusal, occurrence)).toBe(
      "result_accept:workers_unstopped:nudged",
    );
    await f.db
      .delete(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.fixture.task.taskId));
    expect(await slackResultAcceptanceRefusalReason(f.db, refusal, occurrence)).toBe(
      "result_accept:workers_unstopped:nudged",
    );
    const systemInputs = await f.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, f.fixture.task.taskId),
          eq(events.eventType, "SystemInput"),
          sql`${events.payload}->>'kind' = ${NUDGE_KIND}`,
        ),
      );
    expect(systemInputs).toHaveLength(1);
  });

  it("follows up with the warning a routing worker settles after the inline wait", async () => {
    const f = await setup();
    await addWorker(f.db, f.fixture);
    const normalized = normalizeSlackPress(f.fixture.slack.integration, press(f.fixture));
    if (!normalized) throw new Error("press did not normalize");
    // A routing worker leased the delivery before the inline path admitted it.
    const admitted = await f.db.transaction(async (tx) => {
      await prepareInboxAdmissionAccount(tx, normalized.occurrence.accountId);
      return admitInboxOccurrence(tx, normalized.occurrence);
    });
    if (!admitted.deliveryId) throw new Error("press admission missing delivery");
    const after: (() => Promise<void>)[] = [];
    await processSlackPressInline(f.db, f.fixture.slack.integration, normalized, {
      clientFactory: () => f.fake,
      budgetMs: 1,
      after: (work) => {
        after.push(work);
      },
    });
    expect(texts(f.fake)).toEqual(["This action is still processing. Press again to check it."]);
    await processIntegrationDelivery(f.db, admitted.deliveryId);
    for (const work of after) await work();
    expect(texts(f.fake)).toEqual([
      "This action is still processing. Press again to check it.",
      WORKERS_NUDGED,
    ]);
    expect(await nudges(f.db, f.fixture)).toHaveLength(1);
  });

  it("posts the warning ephemerally when Slack refuses the response URL", async () => {
    const f = await setup({ fake: { responseUrlError: "expired_url" } });
    await addWorker(f.db, f.fixture);
    await f.deliver(press(f.fixture));
    expect(f.fake.callsTo("response_url")).toHaveLength(1);
    expect(f.fake.callsTo("chat.postEphemeral").map((call) => call.args)).toEqual([
      expect.objectContaining({
        channel: CHANNEL,
        user: REVIEWER_SLACK_USER,
        text: WORKERS_NUDGED,
      }),
    ]);
  });

  it("warns about an invalidated attempt while the coordinator's notice delivery is held", async () => {
    const f = await setup();
    const child = await scaffoldTask(f.db, {
      accountId: f.fixture.task.accountId,
      userId: f.fixture.task.userId,
      withWorker: false,
      taskNumber: 4501,
      taskSlug: "late-card-child",
    });
    await updateTaskPolicy(f.db, child.taskId, {
      projectId: f.fixture.task.projectId,
      relatedTaskId: f.fixture.task.taskId,
    });
    await f.db
      .update(tasks)
      .set({ createdAt: new Date(Date.now() + 60_000) })
      .where(eq(tasks.id, child.taskId));
    const held = Promise.withResolvers<undefined>();
    drainLaneTestHooks.beforeLaneExit = () => held.promise;
    try {
      await f.deliver(press(f.fixture));
      expect(texts(f.fake)).toEqual([
        resultAcceptanceRefusalWarning("inputs_changed", "invalidated"),
      ]);
      const [attempt] = await f.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, f.fixture.submitted.attemptId));
      expect(attempt?.state).toBe("invalidated");
    } finally {
      held.resolve(undefined);
      drainLaneTestHooks.beforeLaneExit = undefined;
    }
    await flushBackgroundWork();
  });

  it("follows a still-processing reply with the warning once the refusal settles", async () => {
    const f = await setup();
    await addWorker(f.db, f.fixture);
    const gate = Promise.withResolvers<undefined>();
    resultAcceptanceRefusalTestHooks.beforeHandle = () => gate.promise;
    try {
      const normalized = normalizeSlackPress(f.fixture.slack.integration, press(f.fixture));
      if (!normalized) throw new Error("press did not normalize");
      const after: (() => Promise<void>)[] = [];
      // The handler is held, so the inline budget always expires first.
      await processSlackPressInline(f.db, f.fixture.slack.integration, normalized, {
        clientFactory: () => f.fake,
        budgetMs: 1,
        after: (work) => {
          after.push(work);
        },
      });
      expect(texts(f.fake)).toEqual(["This action is still processing. Press again to check it."]);
      gate.resolve(undefined);
      for (const work of after) await work();
    } finally {
      resultAcceptanceRefusalTestHooks.beforeHandle = undefined;
    }
    expect(texts(f.fake)).toEqual([
      "This action is still processing. Press again to check it.",
      WORKERS_NUDGED,
    ]);
    expect(await nudges(f.db, f.fixture)).toHaveLength(1);
  });
});

async function setupDisclosure(options: { fake?: FakeSlackOptions } = {}) {
  const f = await setup({ proposal: false, privateOrigin: true, ...options });
  const sourceId = f.fixture.card.channelId;
  const [source] = await f.db.select().from(taskChannels).where(eq(taskChannels.id, sourceId));
  if (!source) throw new Error("source missing");
  const runtimeId = f.fixture.slack.binding.runtimeId;
  if (!runtimeId) throw new Error("binding runtime missing");
  const revisionId = randomUUID();
  const loopId = randomUUID();
  const slackSpec: ChannelSpec = {
    provider: "slack",
    kind: "thread",
    result: true,
    triggerOrigin: false,
    destination: {
      installationId: f.fixture.slack.integration.id,
      channel: "C_SHARED",
      thread_ts: "1700000002.000001",
    },
  };
  const webhookSpec: ChannelSpec = {
    provider: "outgoing_webhook",
    kind: "http_webhook",
    result: true,
    triggerOrigin: false,
    destination: { destinationId: randomUUID() },
  };
  const callbackSpec: ChannelSpec = {
    provider: "outgoing_webhook",
    kind: "http_webhook",
    result: true,
    triggerOrigin: false,
    destination: { destinationId: randomUUID() },
  };
  const config: LoopCreateRevisionConfig = {
    action: "create",
    title: "Task",
    brief: "",
    content: "",
    product: "other",
    requirePlanApproval: false,
    validationEffort: "off",
    runDevServer: false,
    coordinatorAgentOverride: null,
    workerAgentOverrides: {},
    baseBranch: null,
    workOn: "new_branch",
    dedupeKeyTemplate: null,
    followups: {
      repeats: { enabled: false, message: "", max: 3 },
      replies: { enabled: false, message: "" },
    },
    afterClose: { mode: "stop", ttlDays: 30 },
    channels: [slackSpec, webhookSpec, callbackSpec],
    trigger: {
      provider: "slack",
      eventTypes: ["slack.dm_message"],
      connectionKey: f.fixture.slack.integration.id,
      filter: {},
      conditions: [],
      payloadSchemas: { "slack.dm_message": { type: "object" } },
    },
  };
  await f.db.insert(projectLoops).values({
    id: loopId,
    accountId: f.fixture.task.accountId,
    projectId: f.fixture.task.projectId,
    name: "Private Result share",
    action: "create",
    createdBy: f.fixture.task.userId,
  });
  await f.db.insert(projectLoopRevisions).values({
    id: revisionId,
    loopId,
    projectId: f.fixture.task.projectId,
    revisionNumber: 1,
    action: "create",
    workflowId: f.fixture.task.workflowId,
    runtimeId,
    workflowKind: "regular",
    runAsUserId: f.fixture.task.userId,
    config,
    createdBy: f.fixture.task.userId,
  });
  await f.db
    .update(tasks)
    .set({
      loopRevisionId: revisionId,
      integrationOriginChannelKey: source.logicalKey,
      automaticResultChannelKey: source.logicalKey,
    })
    .where(eq(tasks.id, f.fixture.task.taskId));
  await f.db
    .update(taskChannels)
    .set({ privacy: "private", ownerUserId: f.fixture.task.userId, loopRevisionId: revisionId })
    .where(eq(taskChannels.id, sourceId));
  const destinations = [];
  for (const spec of [slackSpec, webhookSpec, callbackSpec]) {
    const [channel] = await f.db
      .insert(taskChannels)
      .values({
        taskId: f.fixture.task.taskId,
        loopRevisionId: revisionId,
        provider: spec.provider,
        kind: spec.kind,
        logicalKey: channelLogicalKey(spec),
        coordinates: spec.destination,
        result: true,
        privacy: "public",
        status: "active",
        accessRevision: source.accessRevision,
        bindingRevision: source.bindingRevision,
      })
      .returning();
    if (!channel) throw new Error("destination missing");
    destinations.push(channel);
  }
  await bumpResultCards(f.db, f.fixture.submitted.attemptId);
  const reloadSource = async () => {
    const [card] = await f.db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, f.fixture.card.id));
    if (!card) throw new Error("source projection missing");
    Object.assign(f.fixture.card, card);
    return card;
  };
  await reloadSource();
  const grants = () =>
    f.db
      .select()
      .from(integrationDisclosureGrants)
      .where(eq(integrationDisclosureGrants.taskId, f.fixture.task.taskId));
  const shared = () =>
    f.db
      .select()
      .from(slackResultCardProjections)
      .where(
        and(
          eq(slackResultCardProjections.attemptId, f.fixture.submitted.attemptId),
          eq(slackResultCardProjections.purpose, "disclosure"),
        ),
      );
  return { ...f, source, destinations, config, revisionId, reloadSource, grants, shared };
}

describe("DM-origin Result disclosure", () => {
  it("waits for private-origin Share consent and posts exactly one public card", async () => {
    const f = await setupDisclosure();
    await drain(f.db);
    const publicPosts = () =>
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED");
    expect(publicPosts()).toEqual([]);
    expect(await f.shared()).toEqual([]);
    const share = press(f.fixture, "result.disclose");
    await f.deliver(share);
    await f.deliver(share);
    await drain(f.db);
    expect(publicPosts()).toHaveLength(1);
    expect(await f.shared()).toHaveLength(1);
    const [card] = await f.shared();
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose_revoke"));
    await drain(f.db);
    expect(f.fake.callsTo("chat.delete")).toHaveLength(1);
    expect(f.fake.callsTo("chat.delete")[0]?.args).toMatchObject({
      channel: "C_SHARED",
      ts: card?.messageTs,
    });
    expect((await f.reloadSource()).desiredDeleted).toBe(false);
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await drain(f.db);
    expect(publicPosts()).toHaveLength(1);
  });

  it("automatically delivers to checked channels of a public origin without offering Share", async () => {
    const f = await setupDisclosure();
    await f.db
      .update(taskChannels)
      .set({ privacy: "public" })
      .where(eq(taskChannels.id, f.source.id));
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await drain(f.db);
    const source = await f.reloadSource();
    const view = await loadResultCardProjectionView(f.db, source);
    expect(view?.disclosure).toBeUndefined();
    expect(JSON.stringify(source.desiredRender)).not.toContain("result.disclose");
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
    expect(await f.shared()).toEqual([]);
  });

  it("refuses a stale Share when the target already belongs to the automatic audience", async () => {
    const f = await setupDisclosure();
    const stale = press(f.fixture, "result.disclose");
    // Keep the capability generation current while changing its source privacy authority.
    await f.db
      .update(taskChannels)
      .set({ privacy: "public" })
      .where(eq(taskChannels.id, f.source.id));
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await drain(f.db);
    await f.deliver(stale);
    await drain(f.db);
    expect(await f.grants()).toEqual([]);
    expect(await f.shared()).toEqual([]);
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
  });
  it("never adds a grant card over a previously confirmed automatic card", async () => {
    const f = await setupDisclosure();
    await f.db
      .update(taskChannels)
      .set({ privacy: "public" })
      .where(eq(taskChannels.id, f.source.id));
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await drain(f.db);
    await f.db
      .update(taskChannels)
      .set({ privacy: "private" })
      .where(eq(taskChannels.id, f.source.id));
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose"));
    await drain(f.db);
    expect(await f.grants()).toEqual([]);
    expect(await f.shared()).toEqual([]);
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
  });

  it("explains excluded destinations without offering Share when only webhooks remain", async () => {
    const f = await setupDisclosure();
    const destination = f.destinations[0];
    if (!destination) throw new Error("destination missing");
    await f.db
      .update(taskChannels)
      .set({ status: "closed" })
      .where(eq(taskChannels.id, destination.id));
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    const card = await f.reloadSource();
    const view = await loadResultCardProjectionView(f.db, card);
    if (!view) throw new Error("source view missing");
    const actions = resultCardActions({
      view,
      taskId: f.fixture.task.taskId,
      generation: card.generation,
      expiresAt: new Date(Date.now() + 600000),
    });
    expect(JSON.stringify(card.desiredRender)).toContain("Not shared with Webhook destination");
    expect(JSON.stringify(card.desiredRender)).toContain("they can't be withdrawn later");
    expect(JSON.stringify(actions)).not.toContain("Share result");
    await drain(f.db);
    const writes = f.fake
      .callsTo("chat.update")
      .filter((call) => isJsonObject(call.args) && call.args.channel === "D_REVIEW");
    expect(JSON.stringify(writes)).toContain('"type":"context"');
    expect(JSON.stringify(writes)).toContain("Not shared with Webhook destination");
    expect(await f.grants()).toEqual([]);
  });

  it("explains excluded destinations using readable names in the Share confirmation", async () => {
    const f = await setupDisclosure();
    for (const [index, channel] of f.destinations.slice(1).entries()) {
      const destinationId = channel.coordinates.destinationId;
      if (typeof destinationId !== "string") throw new Error("webhook destination missing");
      await f.db.insert(projectWebhookDestinations).values({
        id: destinationId,
        accountId: f.fixture.task.accountId,
        projectId: f.fixture.task.projectId,
        name: `Deploy hook ${String(index + 1)}`,
        url: "https://receiver.example/hook",
      });
    }
    await f.deliver(press(f.fixture, "result.disclose"));
    const confirmation = JSON.stringify(texts(f.fake));
    expect(confirmation).toContain("Not shared with Deploy hook");
    expect(confirmation).toContain("Deploy hook 1");
    expect(confirmation).toContain("Deploy hook 2");
    expect(confirmation).toContain("(they can't be withdrawn later).");
    for (const channel of f.destinations.slice(1)) {
      expect(confirmation).not.toContain(channel.coordinates.destinationId);
    }
  });

  it("restricts disclosure cards without a consent snapshot instead of loading private metadata", async () => {
    const f = await setupDisclosure();
    await f.deliver(press(f.fixture, "result.disclose"));
    await drain(f.db);
    const [grant] = await f.grants();
    if (!grant) throw new Error("grant missing");
    await f.db
      .update(integrationDisclosureGrants)
      .set({ consentSnapshot: null })
      .where(eq(integrationDisclosureGrants.id, grant.id));
    await commitSetupTaskEdit(f.db, {
      projectId: f.fixture.task.projectId,
      taskId: f.fixture.task.taskId,
      title: "PRIVATE TITLE AFTER SHARE",
      projectSupportsDeliverable: () => true,
    });
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    const [card] = await f.shared();
    if (!card) throw new Error("shared projection missing");
    const view = await loadResultCardProjectionView(f.db, card);
    expect(view?.taskTitle).toBe("Shared Result");
    expect(view?.summary).toBe("Result details unavailable.");
    expect(view?.documents).toEqual([]);
    const minted = await mintSlackReviewCapability(f.db, {
      integration: f.fixture.slack.integration,
      slackUserId: REVIEWER_SLACK_USER,
      cardId: card.id,
    });
    if (minted.kind !== "minted") throw new Error("review link missing");
    const token = new URL(minted.url).pathname.split("/").at(-1);
    if (!token) throw new Error("review token missing");
    const preview = await readSlackReviewCapabilityView(f.db, token);
    expect(preview.taskTitle).toBe("#7901 Shared Result");
    expect(preview.attempt.summary).toBe("Result details unavailable.");
    expect(preview.items).toEqual([]);
  });

  it("keeps consent-time Result content through title edits, Accept, and grant-backed previews", async () => {
    const f = await setupDisclosure();
    const initial = await loadResultCardProjectionView(f.db, f.fixture.card);
    await f.deliver(press(f.fixture, "result.disclose"));
    await drain(f.db);
    await commitSetupTaskEdit(f.db, {
      projectId: f.fixture.task.projectId,
      taskId: f.fixture.task.taskId,
      title: "LATER PRIVATE ACQUISITION TARGET",
      projectSupportsDeliverable: () => true,
    });
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.accept"));
    await drain(f.db);
    expect(await reviews(f.db, f.fixture)).toHaveLength(1);
    const writes = f.fake
      .callsTo("chat.update")
      .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED");
    expect(writes.length).toBeGreaterThan(0);
    expect(JSON.stringify(writes)).not.toContain("LATER PRIVATE ACQUISITION TARGET");
    expect(JSON.stringify(writes)).toContain(initial?.taskTitle);
    const [card] = await f.shared();
    if (!card) throw new Error("shared projection missing");
    const view = await loadResultCardProjectionView(f.db, card);
    expect(view?.taskTitle).toBe(initial?.taskTitle);
    expect(view?.summary).toBe(initial?.summary);
    const minted = await mintSlackReviewCapability(f.db, {
      integration: f.fixture.slack.integration,
      slackUserId: REVIEWER_SLACK_USER,
      cardId: card.id,
    });
    if (minted.kind !== "minted") throw new Error("shared review handle missing");
    const token = new URL(minted.url).pathname.split("/").at(-1);
    if (!token) throw new Error("review token missing");
    // Code the owner never consented to share: a repository snapshot titled by
    // its branch and a commit, added to the shared attempt after the grant.
    const { task } = f.fixture;
    await f.db.insert(artifacts).values({
      id: "shared-commit",
      taskId: task.taskId,
      projectId: task.projectId,
      agentId: task.coordinator.id,
      type: "commit",
      title: "PRIVATE COMMIT MESSAGE",
      seq: 950,
      refData: {},
    });
    await f.db.insert(resultItems).values([
      {
        id: "shared-code",
        projectId: task.projectId,
        attemptId: f.fixture.submitted.attemptId,
        position: 40,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "private/branch-name",
        displayMetadata: {},
        snapshotSourceTaskId: task.taskId,
        snapshotBranch: "private/branch-name",
        snapshotHeadSha: "a".repeat(40),
      },
      {
        id: "shared-commit-item",
        projectId: task.projectId,
        attemptId: f.fixture.submitted.attemptId,
        position: 41,
        registeredType: "artifact",
        role: "supporting",
        title: "PRIVATE COMMIT MESSAGE",
        displayMetadata: { artifactSnapshot: { type: "commit", taskId: task.taskId } },
        artifactTaskId: task.taskId,
        artifactId: "shared-commit",
      },
    ]);
    const preview = await readSlackReviewCapabilityView(f.db, token);
    expect(JSON.stringify(preview)).not.toContain("LATER PRIVATE ACQUISITION TARGET");
    // A shared card carries only the consented documents: no branch, commit or link.
    expect(preview.items.length).toBeGreaterThan(0);
    expect(preview.items.every((item) => item.diff !== null)).toBe(true);
    expect(preview.items.map((item) => [item.code, item.href])).toEqual(
      preview.items.map(() => [null, null]),
    );
    expect(JSON.stringify(preview)).not.toContain("private/branch-name");
    expect(JSON.stringify(preview)).not.toContain("PRIVATE COMMIT MESSAGE");
    expect((await loadResultCardProjectionView(f.db, await f.reloadSource()))?.taskTitle).toBe(
      "LATER PRIVATE ACQUISITION TARGET",
    );
  });

  it("shares only revocable frozen Result destinations, reports both exclusions, and revokes its own Slack message", async () => {
    const f = await setupDisclosure();
    const view = await loadResultCardProjectionView(f.db, f.fixture.card);
    expect(view?.disclosure).toEqual({ ownerUserId: f.fixture.task.userId, state: "available" });
    const actions = view
      ? resultCardActions({
          view,
          taskId: f.fixture.task.taskId,
          generation: f.fixture.card.generation,
          expiresAt: new Date(Date.now() + 600000),
        })
      : null;
    expect(actions?.overflow_actions?.map((action) => action.text)).toContain("Share result");
    const payload = press(f.fixture, "result.disclose");
    await f.deliver(payload);
    await f.deliver(payload);
    const [grant] = await f.grants();
    expect(await f.grants()).toHaveLength(1);
    expect(grant?.destinationChannelIds).toEqual([f.destinations[0]?.id]);
    expect(grant?.coveredEntities).toEqual([
      { kind: "document", id: f.fixture.current.id, revision: f.fixture.current.revision.id },
    ]);
    expect(
      texts(f.fake).filter(
        (text) =>
          typeof text === "string" &&
          text.includes(
            "Not shared with Webhook destination, Webhook destination (they can't be withdrawn later).",
          ),
      ).length,
    ).toBe(2);
    for (const channel of f.destinations.slice(1))
      expect(JSON.stringify(texts(f.fake))).not.toContain(channel.coordinates.destinationId);
    expect(
      await f.db
        .select()
        .from(integrationOutbox)
        .where(
          inArray(
            integrationOutbox.channelId,
            f.destinations.slice(1).map((channel) => channel.id),
          ),
        ),
    ).toEqual([]);
    await drain(f.db);
    const [card] = await f.shared();
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter(
          (call) =>
            isJsonObject(call.args) &&
            call.args.channel === "D_REVIEW" &&
            Array.isArray(call.args.entities),
        ),
    ).toHaveLength(1);
    expect(card?.messageTs).toBeTruthy();
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose_revoke"));
    await drain(f.db);
    expect((await f.grants())[0]?.revokedAt).toBeInstanceOf(Date);
    expect(
      f.fake
        .callsTo("chat.delete")
        .some(
          (call) =>
            isJsonObject(call.args) &&
            call.args.channel === "C_SHARED" &&
            call.args.ts === card?.messageTs,
        ),
    ).toBe(true);
    expect((await f.shared())[0]?.desiredDeleted).toBe(true);
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await drain(f.db);
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
  });

  it("refuses non-owners and old generations without creating a grant", async () => {
    const f = await setupDisclosure();
    await f.deliver(press(f.fixture, "result.disclose", { user: "UOUTSIDER" }));
    expect(await f.grants()).toEqual([]);
    const stale = value(f.fixture, "result.disclose");
    await bumpResultCards(f.db, f.fixture.submitted.attemptId);
    await f.deliver(press(f.fixture, "result.disclose", { value: stale }));
    expect(await f.grants()).toEqual([]);
  });

  it("refuses an old attempt even when its source card generation is current", async () => {
    const f = await setupDisclosure();
    await f.db
      .update(taskResults)
      .set({ currentAttemptId: null })
      .where(eq(taskResults.taskId, f.fixture.task.taskId));
    await f.deliver(press(f.fixture, "result.disclose"));
    expect(await f.grants()).toEqual([]);
  });

  it("keeps the frozen loop set when other channels attach or a newer revision appears", async () => {
    const f = await setupDisclosure();
    const original = f.destinations[0];
    if (!original) throw new Error("destination missing");
    const [manual] = await f.db
      .insert(taskChannels)
      .values({
        ...original,
        id: randomUUID(),
        loopRevisionId: null,
        logicalKey: "manual",
        coordinates: { ...original.coordinates, channel: "C_MANUAL" },
      })
      .returning();
    const newRevision = randomUUID();
    const [old] = await f.db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, f.revisionId));
    if (!old) throw new Error("revision missing");
    await f.db.insert(projectLoopRevisions).values({
      ...old,
      id: newRevision,
      revisionNumber: 2,
      config: { ...f.config, channels: [] },
    });
    await f.deliver(press(f.fixture, "result.disclose"));
    const [grant] = await f.grants();
    expect(grant?.destinationChannelIds).toEqual([original.id]);
    expect(
      await f.db
        .select()
        .from(integrationOutbox)
        .where(
          eq(integrationOutbox.channelId, manual?.id ?? "00000000-0000-4000-8000-000000000000"),
        ),
    ).toEqual([]);
  });

  it("refuses a revoked disclosure read even if its local tombstone is stale", async () => {
    const f = await setupDisclosure();
    await f.deliver(press(f.fixture, "result.disclose"));
    await drain(f.db);
    const [card] = await f.shared();
    if (!card) throw new Error("shared projection missing");
    const minted = await mintSlackReviewCapability(f.db, {
      integration: f.fixture.slack.integration,
      slackUserId: REVIEWER_SLACK_USER,
      cardId: card.id,
    });
    if (minted.kind !== "minted") throw new Error("shared review handle missing");
    const token = new URL(minted.url).pathname.split("/").at(-1);
    if (!token) throw new Error("review token missing");
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose_revoke"));
    await f.db
      .update(slackResultCardProjections)
      .set({ desiredDeleted: false })
      .where(eq(slackResultCardProjections.id, card.id));
    expect(await loadResultCardProjectionView(f.db, { ...card, desiredDeleted: false })).toBeNull();
    await expect(readSlackReviewCapabilityView(f.db, token)).rejects.toMatchObject({
      code: "capability_invalid",
    });
  });

  it("cancels an unsent share and never recreates the revoked exact-attempt disclosure", async () => {
    const f = await setupDisclosure();
    const share = press(f.fixture, "result.disclose");
    await f.deliver(share);
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose_revoke"));
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose"));
    await f.deliver(share);
    await drain(f.db);
    expect(await f.grants()).toHaveLength(1);
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toEqual([]);
    expect((await f.shared())[0]?.desiredDeleted).toBe(true);
  });

  it("settles a late create after revoke as sent, then cleans up its proven message", async () => {
    const gate: { revoke?: () => Promise<void> } = {};
    const f = await setupDisclosure({
      fake: {
        afterPostMessage: async ({ channel }) => {
          if (channel === "C_SHARED") await gate.revoke?.();
        },
      },
    });
    await f.deliver(press(f.fixture, "result.disclose"));
    await f.reloadSource();
    gate.revoke = () => f.deliver(press(f.fixture, "result.disclose_revoke"));
    await drain(f.db);
    const [card] = await f.shared();
    const [create] = card?.createOpId
      ? await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.id, card.createOpId))
      : [];
    expect(create?.status).toBe("sent");
    expect(
      (await f.grants())[0]?.postedMessages.some(
        (ref) => ref.providerMessageId === card?.messageTs && Boolean(ref.deleteOpId),
      ),
    ).toBe(true);
    expect(
      f.fake
        .callsTo("chat.delete")
        .some((call) => isJsonObject(call.args) && call.args.ts === card?.messageTs),
    ).toBe(true);
  });

  it("reconciles an ambiguous revoked create only to clean up its proven message", async () => {
    const f = await setupDisclosure({
      fake: {
        afterPostMessage: ({ channel }) =>
          channel === "C_SHARED"
            ? Promise.reject(new SlackApiError("chat.postMessage", "timeout"))
            : Promise.resolve(),
      },
    });
    await f.deliver(press(f.fixture, "result.disclose"));
    await drain(f.db);
    const [card] = await f.shared();
    if (!card?.createOpId) throw new Error("disclosure create missing");
    const [before] = await f.db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, card.createOpId));
    expect(before?.status).toBe("unconfirmed");
    await f.reloadSource();
    await f.deliver(press(f.fixture, "result.disclose_revoke"));
    await f.db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0), reconcileDueAt: new Date(0) })
      .where(eq(integrationOutbox.id, card.createOpId));
    const job = createIntegrationOutboxReconcileJob(f.db);
    for (const item of await job.claim(f.db, { limit: 32 })) await job.run(item);
    await drain(f.db);
    expect(
      f.fake
        .callsTo("chat.postMessage")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
    expect(
      f.fake
        .callsTo("chat.delete")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
    expect((await f.grants())[0]?.postedMessages).toHaveLength(1);
  });

  it("revokes disclosure grants when the exact attempt is invalidated", async () => {
    const f = await setupDisclosure();
    await f.deliver(press(f.fixture, "result.disclose"));
    await drain(f.db);
    await requestResultCardDeletion(f.db, f.fixture.submitted.attemptId);
    await drain(f.db);
    expect((await f.grants())[0]?.revokedAt).toBeInstanceOf(Date);
    expect((await f.shared())[0]?.desiredDeleted).toBe(true);
    expect(
      f.fake
        .callsTo("chat.delete")
        .filter((call) => isJsonObject(call.args) && call.args.channel === "C_SHARED"),
    ).toHaveLength(1);
  });
});

function resultChangesHandler() {
  const handler = getCapabilityHandler("result.request_changes");
  if (!handler?.prevalidate) throw new Error("Result changes prevalidation handler missing");
  return handler;
}
