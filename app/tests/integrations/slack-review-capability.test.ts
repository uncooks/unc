import { formatTaskRef } from "@/lib/unc-ref";
import { scaffoldTask } from "../helpers/fixtures";
import { loadResultTaskViewById } from "@/server/engine/results/task-view";
import { getCapabilityHandler } from "@/server/integrations/routing/registry";

import { createHash } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accounts,
  agents,
  artifacts,
  pendingAgentInputs,
  projects,
  accountIntegrationProjects,
  integrationInbox,
  integrationInboxDeliveries,
  canvasSyncRequests,
  integrationDisclosureGrants,
  slackCanvasPublishRequests,
  slackCanvasPublicationDocuments,
  documents,
  externalIdentities,
  members,
  projectIntegrations,
  resultAttempts,
  resultItems,
  resultReviews,
  taskAttachments,
  slackResultCardProjections,
  slackReviewCapabilities,
} from "@/server/db/schema";
import {
  SlackReviewCapabilityError,
  decideWithSlackReviewCapability,
  actWithSlackReviewPublicationCapability,
  mintSlackReviewCapability,
  readSlackReviewCapabilityView,
  slackReviewAuthorControlledFeedback,
  slackReviewDecisionRequestSchema,
  expireSlackReviewCapabilities,
  verifySlackReviewCapability,
} from "@/server/integrations/slack/review-capability";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { flushBackgroundWork } from "@/server/engine/background";
import { resultAcceptanceRefusalWarning } from "@/lib/result-acceptance-refusal";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedSlackAccountIntegration } from "../helpers/slack";
import {
  REVIEWER_SLACK_USER,
  REVIEW_PUBLIC_ORIGIN,
  mintReviewToken,
  seedSlackReviewFixture,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";

import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";

/** The lease token `lease_delivery_to_worker` writes. */
const ROUTING_WORKER = "routing-worker";

/**
 * Run `work` while every new inbox delivery is admitted already leased by a
 * routing worker, so the inline caller's own claim finds nothing to process.
 */
async function withWorkerLeasedDeliveries<T>(db: TestDb, work: () => Promise<T>): Promise<T> {
  await db.execute(sql`
    CREATE FUNCTION lease_delivery_to_worker() RETURNS trigger AS $$
    BEGIN
      NEW.claim_token := 'routing-worker';
      NEW.claim_until := now() + interval '1 hour';
      RETURN NEW;
    END $$ LANGUAGE plpgsql
  `);
  try {
    await db.execute(sql`
      CREATE TRIGGER lease_delivery_to_worker BEFORE INSERT ON integration_inbox_deliveries
      FOR EACH ROW EXECUTE FUNCTION lease_delivery_to_worker()
    `);
    return await work();
  } finally {
    await db.execute(
      sql`DROP TRIGGER IF EXISTS lease_delivery_to_worker ON integration_inbox_deliveries`,
    );
    await db.execute(sql`DROP FUNCTION IF EXISTS lease_delivery_to_worker()`);
  }
}

/** The worker-leased delivery once admitted: release the lease and process it as that worker. */
async function processAsRoutingWorker(db: TestDb) {
  const leased = () =>
    db
      .select({ id: integrationInboxDeliveries.id })
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.claimToken, ROUTING_WORKER));
  await expect.poll(async () => (await leased()).length).toBe(1);
  const [delivery] = await leased();
  if (!delivery) throw new Error("leased delivery missing");
  await db
    .update(integrationInboxDeliveries)
    .set({ claimToken: null, claimUntil: null })
    .where(eq(integrationInboxDeliveries.id, delivery.id));
  await processIntegrationDelivery(db, delivery.id);
}

const originalOrigin = process.env.UNC_PUBLIC_URL;
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  setSlackRoutingClientFactory();
  await cleanup?.();
  cleanup = undefined;
  if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
  else process.env.UNC_PUBLIC_URL = originalOrigin;
});

async function setup(options: NonNullable<Parameters<typeof seedSlackReviewFixture>[1]> = {}) {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const fixture = await seedSlackReviewFixture(db, { ...options });
  return { db, fixture };
}

function mint(db: TestDb, fixture: SlackReviewFixture, slackUserId = REVIEWER_SLACK_USER) {
  return mintSlackReviewCapability(db, {
    integration: fixture.slack.integration,
    slackUserId,
    cardId: fixture.card.id,
  });
}

async function expectInvalid(promise: Promise<object>) {
  await expect(promise).rejects.toMatchObject({
    name: "SlackReviewCapabilityError",
    code: "capability_invalid",
  });
}

async function reviewsOf(db: TestDb, attemptId: string) {
  return db
    .select({
      decision: resultReviews.decision,
      state: resultReviews.state,
      actorUserId: resultReviews.actorUserId,
      feedback: resultReviews.feedback,
      documentPublication: resultReviews.documentPublication,
    })
    .from(resultReviews)
    .where(eq(resultReviews.attemptId, attemptId));
}

async function attemptState(db: TestDb, attemptId: string) {
  const [row] = await db
    .select({ state: resultAttempts.state })
    .from(resultAttempts)
    .where(eq(resultAttempts.id, attemptId));
  return row?.state;
}

describe("Slack review capability mint", () => {
  it("stores only the token hash and a ten minute expiry", async () => {
    const { db, fixture } = await setup();
    const minted = await mint(db, fixture);
    if (minted.kind !== "minted") throw new Error(minted.kind);
    expect(minted.url).toMatch(
      new RegExp(`^${REVIEW_PUBLIC_ORIGIN}/embed/slack/result/[A-Za-z0-9_-]{43}$`),
    );
    const token = minted.url.split("/").pop() ?? "";
    const rows = await db.select().from(slackReviewCapabilities);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      tokenHash: createHash("sha256").update(token).digest("hex"),
      accountId: fixture.task.accountId,
      accountIntegrationId: fixture.slack.integration.id,
      projectIntegrationId: fixture.slack.binding.id,
      externalWorkspaceId: "T1",
      externalUserId: REVIEWER_SLACK_USER,
      userId: fixture.task.userId,
      taskId: fixture.task.taskId,
      resultId: fixture.submitted.resultId,
      attemptId: fixture.submitted.attemptId,
    });
    expect(JSON.stringify(rows)).not.toContain(token);
    expect((row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0)).toBe(600_000);
    expect(minted.expiresAt).toEqual(row?.expiresAt);
  });

  it("answers unlinked without an identity mapping or account membership", async () => {
    const { db, fixture } = await setup();
    await expect(mint(db, fixture, "U_STRANGER")).resolves.toEqual({ kind: "unlinked" });
    await db
      .update(externalIdentities)
      .set({ externalUserId: "U_MOVED" })
      .where(eq(externalIdentities.externalUserId, REVIEWER_SLACK_USER));
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unlinked" });
    await db
      .update(externalIdentities)
      .set({ externalUserId: REVIEWER_SLACK_USER })
      .where(eq(externalIdentities.externalUserId, "U_MOVED"));
    await db
      .delete(members)
      .where(
        and(
          eq(members.organizationId, fixture.task.accountId),
          eq(members.userId, fixture.task.userId),
        ),
      );
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unlinked" });
    expect(await db.select().from(slackReviewCapabilities)).toEqual([]);
  });

  it("is unavailable for a foreign installation, a deleted card, a disabled binding, a removed grant, an invalidated attempt or no public origin", async () => {
    const { db, fixture } = await setup();
    const other = await seedSlackAccountIntegration(db, fixture.task, {
      externalWorkspaceId: "T_OTHER",
    });
    await expect(
      mintSlackReviewCapability(db, {
        integration: other,
        slackUserId: REVIEWER_SLACK_USER,
        cardId: fixture.card.id,
      }),
    ).resolves.toEqual({ kind: "unavailable" });

    await db
      .update(slackResultCardProjections)
      .set({ desiredDeleted: true })
      .where(eq(slackResultCardProjections.id, fixture.card.id));
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unavailable" });
    await db
      .update(slackResultCardProjections)
      .set({ desiredDeleted: false })
      .where(eq(slackResultCardProjections.id, fixture.card.id));

    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(projectIntegrations.id, fixture.slack.binding.id));
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unavailable" });
    await db
      .update(projectIntegrations)
      .set({ disabledAt: null, disabledReason: null })
      .where(eq(projectIntegrations.id, fixture.slack.binding.id));

    const [grant] = await db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, fixture.slack.integration.id))
      .returning();
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unavailable" });
    if (grant) await db.insert(accountIntegrationProjects).values(grant);

    delete process.env.UNC_PUBLIC_URL;
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unavailable" });
    process.env.UNC_PUBLIC_URL = REVIEW_PUBLIC_ORIGIN;

    await db
      .update(resultAttempts)
      .set({ state: "invalidated" })
      .where(eq(resultAttempts.id, fixture.submitted.attemptId));
    await expect(mint(db, fixture)).resolves.toEqual({ kind: "unavailable" });
    expect(await db.select().from(slackReviewCapabilities)).toEqual([]);
  });
});

describe("Slack review capability verification", () => {
  it.each(["account", "project"] as const)(
    "refuses %s deletion for a retained token and a Result without documents",
    async (scope) => {
      const { db, fixture } = await setup();
      const token = await mintReviewToken(db, fixture);
      await db.delete(resultItems).where(eq(resultItems.attemptId, fixture.submitted.attemptId));
      await expect(readSlackReviewCapabilityView(db, token)).resolves.toBeDefined();
      if (scope === "account")
        await db
          .update(accounts)
          .set({ deletionStartedAt: new Date() })
          .where(eq(accounts.id, fixture.task.accountId));
      else
        await db
          .update(projects)
          .set({ canvasDeletionStartedAt: new Date() })
          .where(eq(projects.id, fixture.task.projectId));
      await expectInvalid(verifySlackReviewCapability(db, token));
      await expectInvalid(readSlackReviewCapabilityView(db, token));
      await expect(
        loadResultTaskViewById(db, {
          projectId: fixture.task.projectId,
          resultId: fixture.submitted.resultId,
          viewerUserId: fixture.task.userId,
        }),
      ).rejects.toThrow();
      expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
    },
  );

  it("refuses malformed, unknown and expired handles alike", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    await expect(verifySlackReviewCapability(db, token)).resolves.toMatchObject({
      userId: fixture.task.userId,
      attemptId: fixture.submitted.attemptId,
    });
    await expectInvalid(verifySlackReviewCapability(db, "short"));
    await expectInvalid(verifySlackReviewCapability(db, "A".repeat(43)));
    await db.update(slackReviewCapabilities).set({
      createdAt: new Date(Date.now() - 20 * 60_000),
      expiresAt: new Date(Date.now() - 11 * 60_000),
    });
    await expectInvalid(verifySlackReviewCapability(db, token));
  });

  it("rechecks identity, membership, binding and grant on every use", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);

    await db
      .update(externalIdentities)
      .set({ externalUserId: "U_MOVED" })
      .where(eq(externalIdentities.externalUserId, REVIEWER_SLACK_USER));
    await expectInvalid(readSlackReviewCapabilityView(db, token));
    await db
      .update(externalIdentities)
      .set({ externalUserId: REVIEWER_SLACK_USER })
      .where(eq(externalIdentities.externalUserId, "U_MOVED"));
    await expect(verifySlackReviewCapability(db, token)).resolves.toBeDefined();

    await db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "disconnected" })
      .where(eq(projectIntegrations.id, fixture.slack.binding.id));
    await expectInvalid(readSlackReviewCapabilityView(db, token));
    await db
      .update(projectIntegrations)
      .set({ disabledAt: null, disabledReason: null })
      .where(eq(projectIntegrations.id, fixture.slack.binding.id));

    const [grant] = await db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, fixture.slack.integration.id))
      .returning();
    await expectInvalid(
      decideWithSlackReviewCapability(db, token, { decision: "accept", commandId: "grant-gone" }),
    );
    if (grant) await db.insert(accountIntegrationProjects).values(grant);

    await db
      .delete(members)
      .where(
        and(
          eq(members.organizationId, fixture.task.accountId),
          eq(members.userId, fixture.task.userId),
        ),
      );
    await expectInvalid(readSlackReviewCapabilityView(db, token));
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
  });

  it("binds the handle to its stored task, Result and attempt", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    await db.update(slackReviewCapabilities).set({ resultId: "01OTHERRESULT0000000000000" });
    await expectInvalid(verifySlackReviewCapability(db, token));
  });
});

describe("Slack review capability view", () => {
  it("returns the exact attempt, its document diffs and the member's decisions", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const view = await readSlackReviewCapabilityView(db, token);
    expect(view.attempt).toMatchObject({
      number: 1,
      state: "submitted",
      summary: "Review the documents",
    });
    expect(view.items.map((item) => [item.type, item.diff === null])).toEqual([
      ["document_revision", false],
      ["document_proposal", false],
    ]);
    expect(view.items[0]?.diff?.to.body).toBe("Final\nKeep\nAdded");
    expect(view.items[1]?.diff?.to.body).toBe("# Launch notes\n\nReviewed content.");
    expect(view.reviews).toEqual([]);
    expect(view.status).toBe("ready_for_review");
    expect(view.taskTitle).toMatch(/^#\d+ \S/);
    expect(view.items.map((item) => item.publishStatus)).toEqual([null, null]);
    expect(view.allowedActions).toEqual(["accept", "accept_and_publish", "request_changes"]);
    expect(JSON.stringify(view)).not.toContain(token);
  });
});

describe("Slack review capability item lines", () => {
  it("gives each line the web card's type, code and an absolute destination on its own attempt", async () => {
    const { db, fixture } = await setup();
    const { task } = fixture;
    const attemptId = fixture.submitted.attemptId;
    const item = (
      position: number,
      values: Partial<typeof resultItems.$inferInsert>,
    ): typeof resultItems.$inferInsert => ({
      id: `line-${String(position)}`,
      projectId: task.projectId,
      attemptId,
      position,
      registeredType: "artifact",
      role: "supporting",
      title: `Line ${String(position)}`,
      displayMetadata: {},
      ...values,
    });
    await db.insert(artifacts).values(
      (
        [
          ["line-file", "file"],
          ["line-commit", "commit"],
          ["line-pushed", "branch-pushed"],
        ] as const
      ).map(([id, type], index) => ({
        id,
        taskId: task.taskId,
        projectId: task.projectId,
        agentId: task.coordinator.id,
        type,
        title: id,
        seq: 900 + index,
        refData: {},
      })),
    );
    await db.insert(resultItems).values([
      item(10, {
        registeredType: "repository_snapshot",
        role: "primary",
        title: "feature/lines",
        snapshotSourceTaskId: task.taskId,
        snapshotBranch: "feature/lines",
        snapshotHeadSha: "0123456789abcdef0123456789abcdef01234567",
        snapshotProvider: "github",
        snapshotPrNumber: 12,
        snapshotPrUrl: "https://github.com/acme/app/pull/12",
      }),
      item(11, {
        artifactTaskId: task.taskId,
        artifactId: "line-file",
        displayMetadata: { artifactSnapshot: { type: "file", title: "Report", refData: {} } },
      }),
      item(12, {
        artifactTaskId: task.taskId,
        artifactId: "line-commit",
        displayMetadata: { artifactSnapshot: { type: "commit", taskId: task.taskId } },
      }),
      item(13, { registeredType: "task", directTaskId: task.taskId }),
      item(14, {
        artifactTaskId: task.taskId,
        artifactId: "line-pushed",
        displayMetadata: { artifactSnapshot: { type: "branch-pushed" } },
      }),
    ]);
    const token = await mintReviewToken(db, fixture);
    await decideWithSlackReviewCapability(db, token, {
      decision: "request_changes",
      commandId: "slack-lines-changes",
      feedback: "Revise.",
    });
    await commitResultSubmission(db, {
      taskId: task.taskId,
      projectId: task.projectId,
      coordinatorAgentId: task.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "slack-lines-resubmit",
        summary: "Second",
        include: [fixture.current.resultRef],
      },
      repository: null,
    });

    const web = await loadResultTaskViewById(db, {
      projectId: task.projectId,
      resultId: fixture.submitted.resultId,
      viewerUserId: task.userId,
    });
    const refOf = (id: string) =>
      web?.attempts.find((attempt) => attempt.id === attemptId)?.items.find((i) => i.id === id)
        ?.ref ?? "missing";
    const view = await readSlackReviewCapabilityView(db, token);
    const lines = view.items.filter((line) => line.id.startsWith("line-"));
    // The pushed-branch receipt is evidence, not a deliverable: the web card hides it too.
    expect(lines.map((line) => line.id)).toEqual(["line-10", "line-11", "line-12", "line-13"]);
    const [code, file, commit, child] = lines;
    expect(code).toMatchObject({
      typeLabel: "code",
      code: {
        branch: "feature/lines",
        headSha: "0123456789abcdef0123456789abcdef01234567",
        pullRequest: { provider: "github", number: 12 },
      },
      sourceUnavailable: false,
      href: "https://github.com/acme/app/pull/12",
    });
    for (const [line, id] of [
      [file, "line-11"],
      [commit, "line-12"],
    ] as const) {
      // The exact item on the embed's own attempt, though attempt 2 is current.
      expect(refOf(id)).toMatch(/\/result\/\d+-1\/\d+$/);
      expect(line?.href).toMatch(new RegExp(`^${REVIEW_PUBLIC_ORIGIN}/`));
      expect(line?.href?.endsWith(`?ref=${encodeURIComponent(refOf(id))}`)).toBe(true);
      expect(line?.code).toBeNull();
    }
    expect(child?.href).toBe(`${REVIEW_PUBLIC_ORIGIN}/api/go/task/${task.taskId}`);
    // Documents keep their diff; their line has nowhere else to go.
    expect(view.items.filter((line) => line.diff !== null).map((line) => line.href)).toEqual([
      null,
      null,
    ]);
  });
});

describe("Slack review capability decisions", () => {
  it("refuses failed embed prevalidation without admitting feedback or mutating the Result", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const before = await db.select().from(integrationInbox);
    vi.spyOn(resultChangesHandler(), "prevalidate").mockRejectedValueOnce(
      new Error("private input details"),
    );
    await expect(
      decideWithSlackReviewCapability(db, token, {
        decision: "request_changes",
        commandId: "prevalidation-refused",
        feedback: "Do not admit this",
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      message: "This Result feedback is not available",
    });
    expect(await db.select().from(integrationInbox)).toHaveLength(before.length);
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
    expect(await attemptState(db, fixture.submitted.attemptId)).toBe("submitted");
  });

  it("accepts and publishes as the token's member, then replays a lost response", async () => {
    const { db, fixture } = await setup({});
    const token = await mintReviewToken(db, fixture);
    const prepared = await actWithSlackReviewPublicationCapability(db, token, {
      action: "prepare",
      provider: "slack",
      requestNonce: "embed-accept-opening",
    });
    if (!("choices" in prepared) || !prepared.choices[0])
      throw new Error("publication choice missing");
    const documentPublication = prepared.choices[0].documentPublication;
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    const request = {
      decision: "accept_and_publish" as const,
      commandId: "slack-accept-1",
      documentPublication,
    };
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "accepted",
      replayed: false,
    });
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "accepted",
      replayed: true,
    });
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([
      {
        decision: "accept",
        state: "committed",
        actorUserId: fixture.task.userId,
        feedback: null,
        documentPublication,
      },
    ]);
    const [proposalItem] = await db
      .select({ documentId: resultItems.documentId })
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, fixture.submitted.attemptId),
          eq(resultItems.registeredType, "document_proposal"),
        ),
      );
    const documentId = proposalItem?.documentId ?? "";
    expect(
      await db
        .select({ placement: documents.placement })
        .from(documents)
        .where(eq(documents.id, documentId)),
    ).toEqual([{ placement: "library" }]);
    expect(
      await db
        .select({ reason: canvasSyncRequests.reason })
        .from(canvasSyncRequests)
        .where(eq(canvasSyncRequests.documentId, documentId)),
    ).toEqual([{ reason: "publish" }]);
    const [consumed] = await db
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
    expect(consumed).toMatchObject({
      consumedCommandId: request.commandId,
      consumedActorUserId: fixture.task.userId,
    });
    expect(consumed?.consumedAt).toBeInstanceOf(Date);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);

    const view = await readSlackReviewCapabilityView(db, token);
    expect(view.attempt.state).toBe("accepted");
    expect(view.status).toBe("accepted");
    expect(view.items.find((item) => item.type === "document_proposal")?.publishStatus).toBe(
      "publishing",
    );
    expect(view.allowedActions).toEqual([]);
    expect(view.reviews).toMatchObject([{ decision: "accept" }]);
    await expect(
      decideWithSlackReviewCapability(db, token, { decision: "accept", commandId: "slack-2" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("answers a refused Accept with the acceptance warning and nudges the coordinator", async () => {
    const { db, fixture } = await setup({});
    const token = await mintReviewToken(db, fixture);
    await db.insert(agents).values({
      taskId: fixture.task.taskId,
      roleId: fixture.task.workerRoleId,
      state: "idle",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/wt-embed-worker",
      branchName: "embed-worker",
      wireName: "embed-worker",
      instanceIndex: 2,
    });
    await expect(
      decideWithSlackReviewCapability(db, token, {
        decision: "accept",
        commandId: "slack-embed-refused",
      }),
    ).rejects.toMatchObject({
      code: "acceptance_refused",
      message: resultAcceptanceRefusalWarning("workers_unstopped", "nudged"),
    });
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
    await flushBackgroundWork();
    expect(
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, fixture.task.taskId),
            eq(pendingAgentInputs.kind, "result_accept_workers_unstopped_nudge"),
          ),
        ),
    ).toHaveLength(1);
  });

  it("requests changes with the note in one transaction and replays a lost response", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const source = await scaffoldTask(db, {
      accountId: fixture.task.accountId,
      userId: fixture.task.userId,
    });
    const ref = formatTaskRef(source.projectSlug, source.taskNumber);
    const feedback = `Tighten both documents using ${ref}.`;
    const request = slackReviewDecisionRequestSchema.parse({
      decision: "request_changes",
      commandId: "slack-changes-1",
      feedback: `  ${feedback}  `,
    });
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "changes_requested",
      replayed: false,
    });
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "changes_requested",
      replayed: true,
    });
    expect(await attemptState(db, fixture.submitted.attemptId)).toBe("changes_requested");
    const reviews = await reviewsOf(db, fixture.submitted.attemptId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.feedback).toMatch(
      /^The user requested changes on unc:\/\/\S+\.\n\nAdditional feedback:\n\nTighten both documents using unc:\/\/\S+\.$/,
    );
    // The generated exact Result attempt in the delivery wrapper is not authored feedback.
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(
          and(eq(taskAttachments.taskId, fixture.task.taskId), isNull(taskAttachments.documentId)),
        ),
    ).toEqual([expect.objectContaining({ kind: "task", retentionSourceTaskId: source.taskId })]);
  });

  function changesRequest(commandId: string) {
    return slackReviewDecisionRequestSchema.parse({
      decision: "request_changes",
      commandId,
      feedback: "Tighten the plan.",
    });
  }

  it("waits for the decision of a routing worker that leased the delivery first", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const request = changesRequest("slack-changes-leased");
    const deciding = withWorkerLeasedDeliveries(db, async () => {
      const decided = decideWithSlackReviewCapability(db, token, request);
      await processAsRoutingWorker(db);
      return decided;
    });
    await expect(deciding).resolves.toEqual({ outcome: "changes_requested", replayed: false });
    expect(await attemptState(db, fixture.submitted.attemptId)).toBe("changes_requested");
  });

  it("answers processing when the worker's decision outlasts the wait, then replays the same command", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const request = changesRequest("slack-changes-slow");
    await withWorkerLeasedDeliveries(db, () =>
      expect(
        decideWithSlackReviewCapability(db, token, request, { decisionWaitMs: 0 }),
      ).rejects.toMatchObject({ name: "SlackReviewCapabilityError", code: "processing" }),
    );
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
    await processAsRoutingWorker(db);
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "changes_requested",
      replayed: true,
    });
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toHaveLength(1);
  });

  it("persists neither the feedback nor the state change when the decision fails", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    await db.execute(sql`
      CREATE FUNCTION fail_changes_requested() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced decision failure'; END $$ LANGUAGE plpgsql
    `);
    try {
      await db.execute(sql`
        CREATE TRIGGER fail_changes_requested BEFORE UPDATE ON result_attempts
        FOR EACH ROW WHEN (NEW.state = 'changes_requested')
        EXECUTE FUNCTION fail_changes_requested()
      `);
      await expect(
        decideWithSlackReviewCapability(db, token, {
          decision: "request_changes",
          commandId: "slack-forced-failure",
          feedback: "This must not land.",
        }),
      ).rejects.toThrow();
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS fail_changes_requested ON result_attempts`);
      await db.execute(sql`DROP FUNCTION IF EXISTS fail_changes_requested()`);
    }
    expect(await attemptState(db, fixture.submitted.attemptId)).toBe("submitted");
    const reviews = await reviewsOf(db, fixture.submitted.attemptId);
    expect(reviews.filter((review) => review.state === "committed")).toEqual([]);
    expect(reviews.filter((review) => review.feedback !== null)).toEqual([]);
  });

  it("keeps an old handle on its own attempt after a newer attempt of the same Result", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    await expect(
      decideWithSlackReviewCapability(db, token, {
        decision: "request_changes",
        commandId: "slack-changes-before-resubmit",
        feedback: "Revise the revision.",
      }),
    ).resolves.toEqual({ outcome: "changes_requested", replayed: false });
    const next = await commitResultSubmission(db, {
      taskId: fixture.task.taskId,
      projectId: fixture.task.projectId,
      coordinatorAgentId: fixture.task.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: "slack-review-resubmit",
        summary: "Revised documents",
        include: [fixture.current.resultRef],
      },
      repository: null,
    });
    expect(next).toMatchObject({ resultId: fixture.submitted.resultId, attemptNumber: 2 });

    const view = await readSlackReviewCapabilityView(db, token);
    expect(view.attempt).toMatchObject({ number: 1, state: "changes_requested" });
    expect(view.status).toBe("changes_requested");
    expect(view.allowedActions).toEqual([]);
    await expect(
      decideWithSlackReviewCapability(db, token, { decision: "accept", commandId: "slack-old" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await attemptState(db, next.attemptId)).toBe("submitted");
    expect(await reviewsOf(db, next.attemptId)).toEqual([]);
  });

  it("refuses a decision on an attempt invalidated after mint", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    await db
      .update(resultAttempts)
      .set({ state: "invalidated" })
      .where(eq(resultAttempts.id, fixture.submitted.attemptId));
    const invalidated = await readSlackReviewCapabilityView(db, token);
    expect(invalidated.allowedActions).toEqual([]);
    expect(invalidated.status).toBe("invalidated");
    await expect(
      decideWithSlackReviewCapability(db, token, { decision: "accept", commandId: "slack-inv" }),
    ).rejects.toBeInstanceOf(SlackReviewCapabilityError);
    expect(await reviewsOf(db, fixture.submitted.attemptId)).toEqual([]);
  });

  it("resumes a pending document application on a lost-response retry", async () => {
    const { db, fixture } = await setup({ provider: true });
    const token = await mintReviewToken(db, fixture);
    const request = { decision: "accept" as const, commandId: "slack-accept-provider" };
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "document_application_pending",
      replayed: false,
    });
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toEqual({
      outcome: "document_application_pending",
      replayed: false,
    });
    const reviews = await reviewsOf(db, fixture.submitted.attemptId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ decision: "accept", state: "pending" });
  });
});

describe("Slack review immutable publication choices", () => {
  async function prepare(db: TestDb, token: string, requestNonce: string) {
    const prepared = await actWithSlackReviewPublicationCapability(db, token, {
      action: "prepare",
      provider: "slack",
      requestNonce,
    });
    if (!("choices" in prepared) || !prepared.choices[0])
      throw new Error("publication choice missing");
    return prepared.choices[0].documentPublication;
  }
  async function effects(db: TestDb) {
    return {
      reviews: await db.select().from(resultReviews),
      grants: await db.select().from(integrationDisclosureGrants),
      sync: await db.select().from(canvasSyncRequests),
      requests: await db.select().from(slackCanvasPublishRequests),
      associations: await db.select().from(slackCanvasPublicationDocuments),
    };
  }

  it("viewing and preparing an immutable choice never imply acceptance, application, or consent", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    await readSlackReviewCapabilityView(db, token);
    expect(await db.select().from(slackCanvasPublishRequests)).toEqual([]);
    const documentPublication = await prepare(db, token, "view-only-opening");
    const before = await effects(db);
    await readSlackReviewCapabilityView(db, token);
    expect(await prepare(db, token, "view-only-opening")).toEqual(documentPublication);
    expect(await effects(db)).toEqual(before);
    expect(before.requests).toHaveLength(1);
    expect(before.requests[0]).toMatchObject({
      consumedAt: null,
      snapshot: {
        surface: { kind: "embed", projectionId: fixture.card.id },
        destination: { id: fixture.card.channelId },
      },
    });
    expect(before.reviews).toEqual([]);
    expect(before.sync).toEqual([]);
    expect(before.grants).toEqual([]);
    expect(before.associations.every((row) => row.appliedRevisionId === null)).toBe(true);
    expect(await attemptState(db, fixture.submitted.attemptId)).toBe("submitted");
  });

  it("pins a choice to the exact embed handle even for the same mapped member and attempt", async () => {
    const { db, fixture } = await setup();
    const original = await mintReviewToken(db, fixture);
    const other = await mintReviewToken(db, fixture);
    const documentPublication = await prepare(db, original, "handle-bound-opening");
    const before = await effects(db);
    await expect(
      decideWithSlackReviewCapability(db, other, {
        decision: "accept_and_publish",
        commandId: "copied-embed-choice",
        documentPublication,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await effects(db)).toEqual(before);
  });

  it("expires a prepared choice without expiring the still-valid review handle", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const documentPublication = await prepare(db, token, "expired-choice-opening");
    await db
      .update(slackCanvasPublishRequests)
      .set({ expiresAt: new Date(0) })
      .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
    const before = await effects(db);
    expect(await verifySlackReviewCapability(db, token)).toMatchObject({
      userId: fixture.task.userId,
    });
    await expect(
      decideWithSlackReviewCapability(db, token, {
        decision: "accept_and_publish",
        commandId: "expired-choice",
        documentPublication,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await effects(db)).toEqual(before);
  });

  it("conflicts on same-command changed selection rather than silently consuming the newest opening", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const first = await prepare(db, token, "first-opening");
    const later = await prepare(db, token, "later-opening");
    expect(first.requestId).not.toBe(later.requestId);
    const request = {
      decision: "accept_and_publish" as const,
      commandId: "same-publish-command",
      documentPublication: first,
    };
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toMatchObject({
      outcome: "accepted",
      replayed: false,
    });
    const before = await effects(db);
    await expect(
      decideWithSlackReviewCapability(db, token, { ...request, documentPublication: later }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await effects(db)).toEqual(before);
    await expect(decideWithSlackReviewCapability(db, token, request)).resolves.toMatchObject({
      outcome: "accepted",
      replayed: true,
    });
    expect(await effects(db)).toEqual(before);
    expect(before.requests.find((row) => row.id === later.requestId)?.consumedAt).toBeNull();
    const proposals = await db
      .select({ documentId: resultItems.documentId })
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, fixture.submitted.attemptId),
          eq(resultItems.registeredType, "document_proposal"),
        ),
      );
    expect(proposals).toHaveLength(1);
    const documentId = proposals[0]?.documentId;
    if (!documentId) throw new Error("applied document missing");
    const [applied] = await db
      .select({ placement: documents.placement, taskId: documents.taskId })
      .from(documents)
      .where(eq(documents.id, documentId));
    // The origin conversation publishes accepted documents to the Library.
    expect(applied).toEqual({ placement: "library", taskId: null });
  });

  it("does not let a standalone Retry consume an unconfirmed draft", async () => {
    const { db, fixture } = await setup();
    const token = await mintReviewToken(db, fixture);
    const documentPublication = await prepare(db, token, "unconfirmed-retry");
    const before = await effects(db);
    expect(
      await actWithSlackReviewPublicationCapability(db, token, {
        action: "controls",
        documentPublication,
      }),
    ).toEqual({ canRetry: false, failureReason: null });
    await expect(
      actWithSlackReviewPublicationCapability(db, token, { action: "retry", documentPublication }),
    ).rejects.toThrow();
    expect(await effects(db)).toEqual(before);
  });
});

describe("Slack review capability wire schema", () => {
  const parse = (body: object) => slackReviewDecisionRequestSchema.safeParse(body).success;

  it("caps every field and refuses unknown keys", () => {
    expect(parse({ decision: "accept", commandId: "c" })).toBe(true);
    expect(parse({ decision: "accept_and_publish", commandId: "c" })).toBe(false);
    expect(parse({ decision: "accept_and_publish", commandId: "c", publishToCanvas: true })).toBe(
      false,
    );
    expect(
      parse({
        decision: "accept",
        commandId: "c",
        documentPublication: {
          provider: "slack",
          requestId: "00000000-0000-4000-8000-000000000001",
        },
      }),
    ).toBe(false);
    expect(parse({ decision: "accept", commandId: "c", extra: 1 })).toBe(false);
    expect(parse({ decision: "accept", commandId: "" })).toBe(false);
    expect(parse({ decision: "accept", commandId: "c".repeat(513) })).toBe(false);
    const changes = { decision: "request_changes", commandId: "c" };
    expect(parse({ ...changes, feedback: "Revise." })).toBe(true);
    expect(parse(changes)).toBe(false);
    expect(parse({ ...changes, feedback: "" })).toBe(false);
    expect(parse({ ...changes, feedback: " \n\t " })).toBe(false);
    expect(parse({ ...changes, feedback: "x".repeat(8193) })).toBe(false);
    expect(parse({ ...changes, feedback: "Revise.", comments: [] })).toBe(false);
  });

  it("counts only the person's own words as author-controlled feedback", () => {
    expect(
      slackReviewAuthorControlledFeedback({
        decision: "request_changes",
        commandId: "c",
        feedback: "Overall note.",
      }),
    ).toBe("Overall note.");
  });
});

describe("Slack review capability expiry", () => {
  it("respects a producer moving the expiry forward before the bounded delete", async () => {
    const { db, fixture } = await setup();
    await mintReviewToken(db, fixture);
    const [row] = await db.select().from(slackReviewCapabilities);
    if (!row) throw new Error("missing capability");
    const now = new Date();
    await db
      .update(slackReviewCapabilities)
      .set({ expiresAt: new Date(now.getTime() - 1) })
      .where(eq(slackReviewCapabilities.id, row.id));
    await db.transaction(async (tx) => {
      await tx
        .update(slackReviewCapabilities)
        .set({ expiresAt: new Date(now.getTime() + 60_000) })
        .where(eq(slackReviewCapabilities.id, row.id));
    });
    expect(await expireSlackReviewCapabilities(db, { now, limit: 1 })).toEqual([]);
    expect(
      await expireSlackReviewCapabilities(db, { now: new Date(now.getTime() + 60_000), limit: 1 }),
    ).toEqual([row.id]);
  });

  it("removes only expired handles", async () => {
    const { db, fixture } = await setup();
    await mintReviewToken(db, fixture);
    await mintReviewToken(db, fixture);
    const [first] = await db
      .select({ id: slackReviewCapabilities.id })
      .from(slackReviewCapabilities);
    await db
      .update(slackReviewCapabilities)
      .set({
        createdAt: new Date(Date.now() - 20 * 60_000),
        expiresAt: new Date(Date.now() - 11 * 60_000),
      })
      .where(eq(slackReviewCapabilities.id, first?.id ?? ""));
    await expect(expireSlackReviewCapabilities(db)).resolves.toHaveLength(1);
    const left = await db.select({ id: slackReviewCapabilities.id }).from(slackReviewCapabilities);
    expect(left).toHaveLength(1);
    expect(left[0]?.id).not.toBe(first?.id);
  });
});

function resultChangesHandler() {
  const handler = getCapabilityHandler("result.request_changes");
  if (!handler?.prevalidate) throw new Error("Result changes prevalidation handler missing");
  return handler;
}
