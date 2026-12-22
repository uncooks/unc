import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { storeTestBlob } from "../helpers/upload-storage";
import { updateTaskPolicy } from "../helpers/fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  pendingAgentInputs,
  runtimes,
  todos,
  uploads,
  projectLinks,
} from "@/server/db/schema";
import {
  formatAnswerLine,
  formatAssignmentFinishedLine,
  formatAssignmentLine,
  formatBlockerResolvedLine,
} from "@/server/engine/messages/delivery";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

import { sendRuntimeCommand } from "@/server/runtime/commands";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

const INCARNATION = "00000000-0000-4000-8000-000000000055";
const UPLOAD_ID = "550e8400-e29b-41d4-a716-446655440055";

beforeEach(() => {
  vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(runtimeConnection.authorityForRuntime).mockReturnValue(null);
  runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  vi.clearAllMocks();
});

async function fixture() {
  const database = await createTestDatabase();
  const { runtimeId } = await createTestRuntime(database.db, {
    accountId: crypto.randomUUID(),
  });
  const task = await scaffoldTask(database.db, {
    withWorker: false,
    withRuntime: { coordinatorRuntimeId: runtimeId },
    coordinatorState: "idle",
  });
  await database.db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
  await database.db
    .update(agents)
    .set({ turnIncarnationId: INCARNATION })
    .where(eq(agents.id, task.coordinator.id));

  return { ...database, task, runtimeId };
}

interface DeliveryCase {
  label: string;
  todoKind: "assignment" | "question" | "blocker";
  pendingKind: "assignment" | "question_answered" | "blocker_resolved" | "assignment_finished";
  textField: "content" | "resolution";
  line: (text: string, seq: number) => string;
}

const CASES: DeliveryCase[] = [
  {
    label: "assignment",
    todoKind: "assignment",
    pendingKind: "assignment",
    textField: "content",
    line: (text, seq) => formatAssignmentLine("coordinator", text, seq),
  },
  {
    label: "answer",
    todoKind: "question",
    pendingKind: "question_answered",
    textField: "resolution",
    line: (text, seq) => formatAnswerLine("worker", null, seq, text),
  },
  {
    label: "blocker resolution",
    todoKind: "blocker",
    pendingKind: "blocker_resolved",
    textField: "resolution",
    line: (text, seq) => formatBlockerResolvedLine("coordinator", seq, text),
  },
  {
    label: "assignment outcome",
    todoKind: "assignment",
    pendingKind: "assignment_finished",
    textField: "resolution",
    line: (text, seq) => formatAssignmentFinishedLine("worker", seq, text),
  },
];

async function insertDelivery(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  task: Awaited<ReturnType<typeof scaffoldTask>>,
  testCase: DeliveryCase,
  seq: number,
  text: string,
) {
  const todoId = ulid();
  await db.insert(todos).values({
    id: todoId,
    taskId: task.taskId,
    seq,
    content: testCase.textField === "content" ? text : `${testCase.label} request`,
    resolution: testCase.textField === "resolution" ? text : null,
    completed: testCase.textField === "resolution",
    completedAt: testCase.textField === "resolution" ? new Date() : null,
    kind: testCase.todoKind,
    targetType: "agent",
    targetAgentId: task.coordinator.id,
  });
  await db.insert(pendingAgentInputs).values({
    id: ulid(),
    taskId: task.taskId,
    targetAgentId: task.coordinator.id,
    payload: testCase.line(text, seq),
    kind: testCase.pendingKind,
    refId: todoId,
    notificationId: testCase.pendingKind === "assignment" ? `assignment:${todoId}` : null,
  });
}

function sentCommand(type: "SendInput" | "AttachUploads") {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, command]) => command)
    .filter((command) => command.type === type);
}

describe("todo PTY delivery filing", () => {
  it.each(CASES)("keeps a 499-character $label inline", async (testCase) => {
    const { db, pglite, task } = await fixture();
    try {
      const text = "x".repeat(499);
      await insertDelivery(db, task, testCase, 1, text);
      await expect(
        dispatchPendingInputsForAgent(db, task.coordinator.id, {
          permitSocketAuthorityFallback: true,
        }),
      ).resolves.toBe("sent");
      expect(sentCommand("AttachUploads")).toEqual([]);
      const [send] = sentCommand("SendInput");
      expect(send?.type === "SendInput" ? send.text : "").toContain(text);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(CASES)("sends a read ref for a 500-character $label", async (testCase) => {
    const { db, pglite, task } = await fixture();
    try {
      const text = "y".repeat(500);
      await insertDelivery(db, task, testCase, 1, text);
      await expect(
        dispatchPendingInputsForAgent(db, task.coordinator.id, {
          permitSocketAuthorityFallback: true,
        }),
      ).resolves.toBe("sent");
      const [send] = sentCommand("SendInput");
      if (send?.type !== "SendInput") throw new Error("SendInput missing");
      expect(send.text).toContain(`unc://${task.projectSlug}/task/${task.taskNumber}/1`);
      expect(send.text).not.toContain(text);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a long assignment raw and sends its ref without attaching uploads", async () => {
    const { db, pglite, task } = await fixture();
    try {
      const text = `${"z".repeat(500)} [spec](upload://${UPLOAD_ID})`;
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: task.projectId,
        taskId: task.taskId,
        uploadedBy: task.userId,
        filename: "spec.md",
        blobId: await storeTestBlob(db),
        sizeBytes: 4,
        mimeType: "text/markdown",
      });
      const assignmentCase = CASES[0];
      if (!assignmentCase) throw new Error("assignment case missing");
      await insertDelivery(db, task, assignmentCase, 1, text);
      const [before] = await db.select().from(pendingAgentInputs);
      expect(before?.payload).toContain(`upload://${UPLOAD_ID}`);

      await expect(
        dispatchPendingInputsForAgent(db, task.coordinator.id, {
          permitSocketAuthorityFallback: true,
        }),
      ).resolves.toBe("sent");

      expect(sentCommand("AttachUploads")).toEqual([]);
      const [send] = sentCommand("SendInput");
      expect(send?.type === "SendInput" ? send.text : "").toContain(
        `unc://${task.projectSlug}/task/${task.taskNumber}/1`,
      );
      const [after] = await db.select().from(pendingAgentInputs);
      expect(after?.payload).toContain(`upload://${UPLOAD_ID}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["present", "absent", "reversed", "revoked"] as const)(
    "uses the owning goal todo ref only when the cross-project link is %s",
    async (linkState) => {
      const { db, pglite, task: recipient } = await fixture();
      try {
        const owner = await scaffoldTask(db, {
          accountId: recipient.accountId,
          userId: recipient.userId,
          withWorker: false,
          taskNumber: 99,
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, owner.taskId, { kind: "goal" });
        const linkId = ulid();
        if (linkState !== "absent") {
          await db.insert(projectLinks).values({
            id: linkId,
            accountId: recipient.accountId,
            sourceProjectId: linkState === "reversed" ? owner.projectId : recipient.projectId,
            targetProjectId: linkState === "reversed" ? recipient.projectId : owner.projectId,
          });
          if (linkState === "revoked")
            await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
        }
        const text = "Goal answer ".repeat(60);
        const todoId = ulid();
        await db.insert(todos).values({
          id: todoId,
          taskId: owner.taskId,
          seq: 7,
          kind: "question",
          content: "Mirrored question",
          resolution: text,
          completed: true,
          completedAt: new Date(),
          targetType: "agent",
          targetAgentId: owner.coordinator.id,
        });
        await db.insert(pendingAgentInputs).values({
          id: ulid(),
          taskId: owner.taskId,
          targetAgentId: recipient.coordinator.id,
          kind: "question_answered",
          refId: todoId,
          payload: formatAnswerLine("goalie", null, 7, text),
        });
        await expect(
          dispatchPendingInputsForAgent(db, recipient.coordinator.id, {
            permitSocketAuthorityFallback: true,
          }),
        ).resolves.toBe("sent");
        const [command] = sentCommand("SendInput");
        if (command?.type !== "SendInput") throw new Error("SendInput missing");
        if (linkState === "present") {
          expect(command.text).toContain(`unc://${owner.projectSlug}/task/99/7`);
          expect(command.text).not.toContain(text);
          expect(command.text).not.toContain(
            `unc://${recipient.projectSlug}/task/${recipient.taskNumber}/7`,
          );
        } else {
          expect(command.text).toContain(text);
          expect(command.text).not.toContain(`unc://${owner.projectSlug}/task/99/7`);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("attaches uploads that stay in short inline text", async () => {
    const { db, pglite, task } = await fixture();
    try {
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: task.projectId,
        taskId: task.taskId,
        uploadedBy: task.userId,
        filename: "spec.md",
        blobId: await storeTestBlob(db),
        sizeBytes: 4,
        mimeType: "text/markdown",
      });
      const testCase = CASES[0];
      if (!testCase) throw new Error("assignment missing");
      await insertDelivery(db, task, testCase, 1, `Read upload://${UPLOAD_ID}`);
      await dispatchPendingInputsForAgent(db, task.coordinator.id, {
        permitSocketAuthorityFallback: true,
      });
      expect(sentCommand("AttachUploads")).toHaveLength(1);
      const [command] = sentCommand("SendInput");
      expect(command?.type === "SendInput" ? command.text : "").toContain("file:///repos/agents/");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
