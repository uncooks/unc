import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agents, events, integrationInbox, pendingAgentInputs } from "@/server/db/schema";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createSlackCoreMention, slackCoreMessage, SLACK_CORE } from "../helpers/slack-core";
import { slackMessageChangedEvent } from "../helpers/slack";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...currentRuntimeConnectionMock(actual),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
  };
});
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});
async function setup() {
  const { db, pglite } = await createTestDatabase();
  const f = await createSlackCoreMention(db);
  cleanup = async () => {
    f.dispose();
    await destroyTestDatabase(pglite);
  };
  const agent = await f.startTask(f.task.id);
  await db
    .update(agents)
    .set({ state: "unknown", runtimeId: null, pid: null })
    .where(eq(agents.id, agent.id));
  return { ...f, db, agent };
}
describe("core input provenance across surfaces", () => {
  it("preserves the provider's original instant beside a later browser input despite delayed admission", async () => {
    const f = await setup(),
      seconds = Math.floor((Date.now() - 3600000) / 1000),
      ts = String(seconds) + ".000300";
    const reply = slackCoreMessage({
      type: "message",
      thread_ts: SLACK_CORE.rootTs,
      ts,
      text: "the original plan",
    });
    f.seedRemoteMessage(reply);
    expect((await f.receive(reply)).status).toBe(200);
    await f.inboxPass();
    const now = new Date(),
      ctx = {
        db: f.db,
        session: {
          session: {
            id: crypto.randomUUID(),
            userId: f.scaffold.userId,
            token: "test",
            createdAt: now,
            updatedAt: now,
            expiresAt: new Date(now.getTime() + 60000),
            activeOrganizationId: f.scaffold.accountId,
          },
          user: {
            id: f.scaffold.userId,
            name: "testuser",
            email: "test@test.local",
            emailVerified: true,
            image: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      };
    const before = Date.now();
    await taskOrchestrationRouter.createCaller(ctx).sendCoordinatorInput({
      commandId: crypto.randomUUID(),
      projectId: f.scaffold.projectId,
      taskId: f.task.id,
      text: "actually, the browser plan",
    });
    const after = Date.now();
    const [source] = await f.db
      .select()
      .from(integrationInbox)
      .where(
        and(
          eq(integrationInbox.connectionKey, f.installation.id),
          eq(integrationInbox.subjectRevision, ts),
        ),
      );
    expect(source?.envelope.subject?.ts).toBe(ts);
    expect(source?.receivedAt.getTime()).toBeGreaterThan(seconds * 1000 + 3500000);
    const chats = await f.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.task.id), eq(events.eventType, "UserChat")));
    const ui = chats.find(
      (row) => "text" in row.payload && row.payload.text === "actually, the browser plan",
    );
    expect(ui?.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(ui?.createdAt.getTime()).toBeLessThanOrEqual(after + 1000);
    const lines = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.task.id));
    expect(lines.some((row) => row.payload.includes("the original plan"))).toBe(true);
    const browser =
      lines.find((row) => row.payload.includes("actually, the browser plan"))?.payload ?? "";
    expect(browser).toMatch(
      /^Message from user_\S+ via unc UI at \S+:\nactually, the browser plan$/,
    );
    const stamps = browser.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/g) ?? [];
    expect(stamps).toHaveLength(1);
    expect(Date.parse(stamps[0] ?? "") - seconds * 1000).toBeGreaterThan(3500000);
  });
  it("keeps edit time and posted time distinct when ingestion order disagrees with provider chronology", async () => {
    const f = await setup(),
      posted = "1800000100.000100",
      edited = "1800000200.000200";
    const original = slackCoreMessage({
      type: "message",
      thread_ts: SLACK_CORE.rootTs,
      ts: posted,
      text: "original",
    });
    f.seedRemoteMessage(original);
    await f.receive(original);
    await f.inboxPass();
    const changed = slackMessageChangedEvent({
      channel: SLACK_CORE.channelId,
      messageTs: posted,
      threadTs: SLACK_CORE.rootTs,
      revisionTs: edited,
      userId: SLACK_CORE.humanUserId,
      text: "corrected",
    });
    await f.receive(changed);
    await f.inboxPass();
    const rows = await f.db
      .select()
      .from(integrationInbox)
      .where(eq(integrationInbox.connectionKey, f.installation.id));
    const originalRow = rows.find((row) => row.subjectRevision === posted),
      editRow = rows.find((row) => row.eventClass === "input_mutation");
    expect(originalRow?.envelope.subject?.ts).toBe(posted);
    expect(editRow?.envelope.subject?.ts).toBe(posted);
    expect(editRow?.subjectRevision).toBe(edited);
    expect(Number(editRow?.subjectRevision) - Number(originalRow?.subjectRevision)).toBeCloseTo(
      100,
      3,
    );
    const lines = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.task.id));
    expect(lines.some((row) => row.payload.includes("corrected"))).toBe(true);
  });
});
