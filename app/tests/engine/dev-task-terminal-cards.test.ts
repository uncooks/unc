import type { JsonObject } from "@/lib/json-value";
import { handleSlackEventsRequest } from "@/server/integrations/slack/ingress";
import { signedSlackCoreRequest } from "../helpers/slack-core";
import { seedExternalIdentity } from "../helpers/slack";
import { taskChannels, projectLinks } from "@/server/db/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  externalIdentities,
  integrationOutbox,
  slackHandoffCards,
  taskHandoffs,
  taskResults,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldSlackHandoffCard } from "../helpers/dev-task";
import { updateTaskPolicy } from "../helpers/fixtures";
import { closeHandoffFixtureTask } from "../helpers/handoff-return";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { materializeHandoffNotices } from "@/server/engine/handoff-notices";
import { repairSlackHandoffCard } from "@/server/integrations/slack/handoff-cards";
import { loadHandoffResult } from "@/server/engine/handoff-result";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { ulid } from "ulid";

afterEach(() => {
  setSlackRoutingClientFactory();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function fixture(db: TestDb) {
  vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
  const f = await scaffoldSlackHandoffCard(db);
  await materializeHandoffNotices(db, f.handoff.id);
  await f.drain();
  await installLegacyTaskStatusPreset(db, f.result.taskId, "running");
  return f;
}
async function accept(db: TestDb, f: Awaited<ReturnType<typeof fixture>>) {
  await updateTaskPolicy(db, f.result.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  const [coordinator] = await db
    .insert(agents)
    .values({
      taskId: f.result.taskId,
      roleId: f.target.coordinatorRoleId,
      state: "working",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/handoff-result",
      branchName: "handoff-result",
      wireName: "coordinator",
      instanceIndex: 1,
    })
    .returning();
  if (!coordinator) throw new Error("coordinator missing");
  const state = await resolveTaskState(db, f.result.taskId);
  if (!state) throw new Error("state missing");
  const submitted = await commitResultSubmission(db, {
    taskId: f.result.taskId,
    projectId: f.target.projectId,
    coordinatorAgentId: coordinator.id,
    executionGeneration: coordinator.executionGeneration,
    expectedCycle: state.cycle,
    request: { commandId: "terminal-submit", summary: "Shipped the card.", include: [] },
    repository: null,
  });
  const assess = await resolveTaskState(db, f.result.taskId);
  if (!assess) throw new Error("assessment missing");
  await acceptResultAttempt(db, {
    taskId: f.result.taskId,
    resultId: submitted.resultId,
    attemptId: submitted.attemptId,
    actor: { kind: "user", id: f.source.userId },
    decision: "accept",
    commandId: "terminal-accept",
    expectedRevision: assess.revision,
    expectedCycle: assess.cycle,
  });
  return submitted;
}
async function terminalCard(db: TestDb, id: string) {
  const [card] = await db
    .select()
    .from(slackHandoffCards)
    .where(and(eq(slackHandoffCards.handoffId, id), eq(slackHandoffCards.purpose, "terminal")));
  if (!card) throw new Error("terminal card missing");
  return card;
}
describe("core development task terminal cards", () => {
  it.each(["cancelled", "failed"] as const)(
    "publishes %s once and deletes progress only after terminal confirmation",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await fixture(db);
        await closeHandoffFixtureTask(db, f.result.taskId, status);
        await materializeHandoffNotices(db, f.handoff.id);
        await f.drain();
        const posts = f.fake.callsTo("chat.postMessage");
        expect(posts).toHaveLength(2);
        expect(JSON.stringify(posts.at(-1)?.args)).toContain(
          status === "failed" ? "Failed" : "Cancelled",
        );
        expect(posts.at(-1)?.args).toMatchObject({
          metadata: { event_type: "unc_outbox" },
          entities: [{ external_ref: { id: f.result.taskId, type: "dev_task" } }],
        });
        const [progress] = await db
          .select()
          .from(slackHandoffCards)
          .where(
            and(
              eq(slackHandoffCards.handoffId, f.handoff.id),
              eq(slackHandoffCards.purpose, "progress"),
            ),
          );
        if (!progress) throw new Error("progress missing");
        await repairSlackHandoffCard(db, progress.id);
        await f.drain();
        expect(f.fake.callsTo("chat.delete")).toHaveLength(1);
        await materializeHandoffNotices(db, f.handoff.id);
        await f.drain();
        expect(f.fake.callsTo("chat.postMessage")).toHaveLength(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("renders the exact accepted Result and accepting member on the terminal entity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: f.source.accountId,
        provider: "slack",
        externalWorkspaceId: "T1",
        externalUserId: "U_ACCEPTOR",
        userId: f.source.userId,
        provenance: "admin_mapping",
      });
      const result = await accept(db, f);
      await materializeHandoffNotices(db, f.handoff.id);
      await f.drain();
      const posted = f.fake.callsTo("chat.postMessage").at(-1)?.args;
      expect(JSON.stringify(posted)).toContain("accepted by");
      expect(posted).toMatchObject({
        entities: [
          {
            entity_payload: {
              fields: {
                description: { value: "Shipped the card." },
                status: { value: "Completed", tag_color: "green" },
              },
            },
          },
        ],
      });
      const card = await terminalCard(db, f.handoff.id);
      expect(card.lastAttemptId).toBe(result.attemptId);
      const [handoff] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id));
      if (!handoff) throw new Error("handoff missing");
      expect((await loadHandoffResult(db, handoff)).result?.attemptId).toBe(result.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("preserves durable terminal demand on a provider failure and sends it after retry", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await closeHandoffFixtureTask(db, f.result.taskId, "cancelled");
      await materializeHandoffNotices(db, f.handoff.id);
      const send = vi
        .spyOn(f.fake, "chatPostMessage")
        .mockRejectedValueOnce(new SlackApiError("chat.postMessage", "ratelimited", 429, 1000));
      await f.drain();
      send.mockRestore();
      const pending = (await db.select().from(integrationOutbox)).find(
        (op) => op.payload.notice?.kind === "handoff_result_returned",
      );
      expect(pending?.status).not.toBe("sent");
      await db
        .update(integrationOutbox)
        .set({ dueAt: new Date(0), retryAfter: new Date(0) })
        .where(eq(integrationOutbox.id, pending?.id ?? ""));
      await f.drain();
      expect(f.fake.callsTo("chat.postMessage")).toHaveLength(2);
      expect((await terminalCard(db, f.handoff.id)).messageTs).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("repairs a confirmed terminal card when acceptance becomes available without reposting", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const accepted = await accept(db, f);
      const [saved] = await db
        .select()
        .from(taskResults)
        .where(eq(taskResults.id, accepted.resultId));
      if (!saved) throw new Error("result missing");
      await db
        .update(taskResults)
        .set({
          state: "cancelled",
          acceptanceCause: null,
          acceptedAt: null,
          acceptanceActorKind: null,
          acceptanceActorId: null,
        })
        .where(eq(taskResults.id, saved.id));
      await db
        .update(taskHandoffs)
        .set({ terminalResult: { attemptId: null, summary: "Task completed." } })
        .where(eq(taskHandoffs.id, f.handoff.id));
      await materializeHandoffNotices(db, f.handoff.id);
      await f.drain();
      const card = await terminalCard(db, f.handoff.id);
      expect(card.lastAttemptId).toBeNull();
      await db
        .update(taskResults)
        .set({
          state: saved.state,
          acceptanceCause: saved.acceptanceCause,
          acceptedAt: saved.acceptedAt,
          acceptanceActorKind: saved.acceptanceActorKind,
          acceptanceActorId: saved.acceptanceActorId,
        })
        .where(eq(taskResults.id, saved.id));
      await repairSlackHandoffCard(db, card.id);
      await f.drain();
      expect(f.fake.callsTo("chat.postMessage")).toHaveLength(2);
      expect(f.fake.callsTo("chat.update").at(-1)?.args).toMatchObject({
        ts: card.messageTs,
        entities: [{ entity_payload: { fields: { description: { value: "Shipped the card." } } } }],
      });
      expect((await terminalCard(db, f.handoff.id)).lastAttemptId).toBe(accepted.attemptId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

import { SlackApiError } from "@/server/integrations/slack/client";

it("serves recorded handoff details through signed ingress and fences viewer, destination and live link", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await fixture(db);
    const { registerSlackRoutingProvider } =
      await import("@/server/integrations/slack/routing-provider");
    registerSlackRoutingProvider();
    await seedExternalIdentity(db, f.source, { externalUserId: "UHANDOFFVIEWER" });
    const scheduled: (() => void | Promise<void>)[] = [];
    let sequence = 0;
    async function receive(overrides: JsonObject = {}) {
      const payload = {
        type: "event_callback",
        api_app_id: "A_FIXTURE",
        team_id: "T1",
        event_id: `handoff-details-${sequence++}`,
        event: {
          type: "entity_details_requested",
          user: "UHANDOFFVIEWER",
          trigger_id: "details-trigger",
          external_ref: { id: f.result.taskId, type: "dev_task" },
          channel: "C1",
          thread_ts: "1.0",
          ...overrides,
        },
      };
      const response = await handleSlackEventsRequest(
        signedSlackCoreRequest(f.integration.id, payload, {
          signingSecret: f.integration.signingSecret,
        }),
        f.integration.id,
        {
          db,
          after: (work) => {
            scheduled.push(work);
          },
          pressClientFactory: () => f.fake,
        },
      );
      expect(response.status).toBe(200);
      for (const work of scheduled.splice(0)) await work();
      return f.fake.callsTo("entity.presentDetails").at(-1)?.args;
    }
    expect(await receive()).toHaveProperty("metadata.external_ref.id", f.result.taskId);
    expect(await receive({ message_ts: "not-this-message" })).toHaveProperty(
      "error.status",
      "not_found",
    );
    expect(await receive({ user: "UUNLINKED" })).toHaveProperty(
      "error.custom_title",
      "Link your Slack account",
    );
    await db
      .update(taskChannels)
      .set({
        privacy: "private",
        ownerUserId: f.source.userId,
        coordinates: { ...f.sourceChannel.coordinates, ownerProviderUserId: "UHANDOFFVIEWER" },
      })
      .where(eq(taskChannels.id, f.sourceChannel.id));
    expect(await receive({ user: "UUNLINKED" })).toHaveProperty("error.status", "not_found");
    expect(await receive()).toHaveProperty("metadata.external_ref.id", f.result.taskId);
    await db
      .delete(projectLinks)
      .where(
        and(
          eq(projectLinks.sourceProjectId, f.source.projectId),
          eq(projectLinks.targetProjectId, f.target.projectId),
        ),
      );
    expect(await receive()).toHaveProperty("error.status", "not_found");
  } finally {
    await destroyTestDatabase(pglite);
  }
});
