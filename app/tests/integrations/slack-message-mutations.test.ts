import { createSlackCoreMention, slackCoreMessage, SLACK_CORE } from "../helpers/slack-core";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  integrationChannelContext,
  pendingAgentInputs,
  taskInputMailbox,
  integrationInbox,
  integrationInboxDeliveries,
  integrationSubjects,
} from "@/server/db/schema";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { slackMessageChangedEvent, slackMessageDeletedEvent } from "../helpers/slack";

const runtimeConnected = { value: false };
vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const mock = currentRuntimeConnectionMock(actual);
  return {
    ...mock,
    authorityForRuntime: vi.fn((runtimeId: string) =>
      runtimeConnected.value ? mock.authorityForRuntime(runtimeId) : null,
    ),
    isRuntimeConnected: vi.fn(() => runtimeConnected.value),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5_000,
  };
});
const sentRuntimeInputs: string[] = [];
vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        const ack = await acceptRuntimeCommand(...args);
        const command = args[1];
        sentRuntimeInputs.push("text" in command ? command.text : "");
        return ack;
      },
    ),
  };
});

beforeEach(() => {
  process.env.VITEST = "true";
  clearSlackSelfIdentityCache();
  runtimeConnected.value = false;
  sentRuntimeInputs.length = 0;
});

describe("SLK core input mutations", () => {
  const replyTs = "1800000001.000100";
  it.each([
    ["original", false, false],
    ["original", true, false],
    ["reply", false, false],
    ["reply", true, false],
    ["original", false, true],
    ["original", true, true],
    ["reply", false, true],
    ["reply", true, true],
  ] as const)(
    "SLK-T04 %s mutation delete=%s closed=%s does not create or reopen",
    async (subject, deleted, closed) => {
      const { db, pglite } = await createTestDatabase();
      const reply = slackCoreMessage({
        type: "message",
        ts: replyTs,
        thread_ts: SLACK_CORE.rootTs,
        text: "original follow-up",
      });
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db, {
          fake: {
            replies: {
              [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [slackCoreMessage(), reply],
            },
          },
        });
        runtimeConnected.value = true;
        await f.startTask(f.task.id);
        runtimeConnected.value = false;
        if (subject === "reply") {
          await f.receive(reply, "EVMUTATIONORIGINAL");
          await f.inboxPass();
        }
        if (closed) {
          const state = await resolveTaskState(db, f.task.id);
          if (!state || state.phase === "closed") throw new Error("open state missing");
          await runGuardedTerminalCommand(db, {
            taskId: f.task.id,
            commandId: "core-mutation-close",
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: state.phase,
              closure: { outcome: "success", cause: "user" },
            },
          });
        }
        const before = await resolveTaskState(db, f.task.id);
        const messageTs = subject === "reply" ? replyTs : SLACK_CORE.rootTs;
        const args = {
          channel: SLACK_CORE.channelId,
          messageTs,
          ...(subject === "reply" ? { threadTs: SLACK_CORE.rootTs } : {}),
          userId: SLACK_CORE.humanUserId,
          revisionTs: "1800000002.000100",
          text: "changed authenticated content",
        };
        const mutation = deleted ? slackMessageDeletedEvent(args) : slackMessageChangedEvent(args);
        expect((await f.receive(mutation, "EVMUTATION")).status).toBe(200);
        await f.inboxPass();
        expect(await f.createdTasks()).toHaveLength(1);
        const after = await resolveTaskState(db, f.task.id);
        expect(after?.phase).toBe(before?.phase);
        expect(after?.cycle).toBe(before?.cycle);
        const [inbox] = await db
          .select()
          .from(integrationInbox)
          .where(eq(integrationInbox.occurrenceId, "EVMUTATION"));
        expect(inbox).toMatchObject({
          eventClass: "input_mutation",
          subjectKey: `${SLACK_CORE.channelId}:${messageTs}`,
          isDelete: deleted,
          reopenAuthority: false,
        });
        const [delivery] = await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.inboxId, inbox?.id ?? ""));
        expect(delivery?.status).toBe("settled");
        expect(delivery?.decision).not.toBe("created");
        const [slot] = await db
          .select()
          .from(integrationSubjects)
          .where(eq(integrationSubjects.subjectKey, `${SLACK_CORE.channelId}:${messageTs}`));
        expect(slot).toMatchObject({
          tombstone: closed ? false : deleted,
          winningRevision: closed ? messageTs : "1800000002.000100",
        });
        const count = (await db.select().from(integrationInboxDeliveries)).length;
        f.restartIngress();
        await f.receive(mutation, "EVMUTATION");
        await f.inboxPass();
        expect(await db.select().from(integrationInboxDeliveries)).toHaveLength(count);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ] as const)(
    "passive Slack delete=%s mutation-before-original=%s is bundled without a wake",
    async (deleted, early) => {
      const { db, pglite } = await createTestDatabase();
      let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
      try {
        f = await createSlackCoreMention(db);
        runtimeConnected.value = true;
        await f.startTask(f.task.id);
        runtimeConnected.value = false;
        f.client.setUser({ id: "UEXTERNAL", team_id: SLACK_CORE.workspaceId });
        const passiveTs = "1800000001.000100";
        const passive = slackCoreMessage({
          type: "message",
          user: "UEXTERNAL",
          ts: passiveTs,
          thread_ts: SLACK_CORE.rootTs,
          text: "external original",
        });
        f.seedRemoteMessage(passive);
        const args = {
          channel: SLACK_CORE.channelId,
          messageTs: passiveTs,
          threadTs: SLACK_CORE.rootTs,
          userId: "UEXTERNAL",
          revisionTs: "1800000002.000100",
          text: "external corrected",
        };
        const mutation = deleted ? slackMessageDeletedEvent(args) : slackMessageChangedEvent(args);
        const sends = [...sentRuntimeInputs];
        const pendingBefore = await db.select().from(pendingAgentInputs);
        const mailboxBefore = await db.select().from(taskInputMailbox);
        if (!early) {
          await f.receive(passive, "EVPASSIVE");
          await f.inboxPass();
        }
        await f.receive(mutation, "EVPASSIVEMUTATION");
        await f.inboxPass();
        if (early) {
          await f.receive(passive, "EVPASSIVE");
          await f.inboxPass();
        }
        const rows = await db.select().from(integrationChannelContext);
        expect(rows).toHaveLength(deleted ? 0 : 1);
        if (!deleted) expect(rows[0]?.text).toContain("external corrected");
        expect(sentRuntimeInputs).toEqual(sends);
        expect(await db.select().from(pendingAgentInputs)).toEqual(pendingBefore);
        expect(await db.select().from(taskInputMailbox)).toEqual(mailboxBefore);
        const member = slackCoreMessage({
          type: "message",
          ts: "1800000003.000100",
          thread_ts: SLACK_CORE.rootTs,
          text: "member continues",
        });
        f.seedRemoteMessage(member);
        await f.receive(member, "EVMEMBERCONTINUES");
        await f.inboxPass();
        expect(await db.select().from(integrationChannelContext)).toHaveLength(0);
        const text = [
          ...(await db.select().from(pendingAgentInputs)),
          ...(await db.select().from(taskInputMailbox)),
        ]
          .map((row) => row.payload)
          .join("\n");
        expect(text).toContain("member continues");
        expect(text).not.toContain("external original");
        expect(text.includes("external corrected")).toBe(!deleted);
        expect(text.includes("<<<previous-channel-context")).toBe(!deleted);
      } finally {
        f?.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("SLK-T04 a different sender cannot edit another person's routed subject", async () => {
    const { db, pglite } = await createTestDatabase();
    let f: Awaited<ReturnType<typeof createSlackCoreMention>> | undefined;
    try {
      f = await createSlackCoreMention(db);
      f.client.setUser({ id: "UOTHER", team_id: SLACK_CORE.workspaceId });
      const mutation = slackMessageChangedEvent({
        channel: SLACK_CORE.channelId,
        messageTs: SLACK_CORE.rootTs,
        revisionTs: "1800000002.000100",
        userId: "UOTHER",
        text: "forged mutation",
      });
      await f.receive(mutation, "EVFORGED");
      await f.inboxPass();
      const [row] = await db
        .select()
        .from(integrationInboxDeliveries)
        .where(
          eq(
            integrationInboxDeliveries.inboxId,
            (
              await db
                .select()
                .from(integrationInbox)
                .where(eq(integrationInbox.occurrenceId, "EVFORGED"))
            )[0]?.id ?? "",
          ),
        );
      expect(row).toMatchObject({ status: "settled", decision: "ignored", reason: "context_only" });
      expect((await f.createdTasks())[0]?.content).not.toContain("forged mutation");
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});
