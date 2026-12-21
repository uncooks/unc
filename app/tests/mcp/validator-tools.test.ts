import { fixtureCodePin } from "../helpers/fixtures";
import { reportFinding } from "@/server/engine/findings";
import {
  loadActiveValidatorAuthority,
  validatorPassBinding,
} from "@/server/mcp/validator-authority";
/* eslint-disable @typescript-eslint/no-restricted-types -- MCP capture server callback erasure */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WebSocket } from "ws";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  pendingAgentInputs,
  taskEffects,
  taskResults,
  tasks,
  todos,
  validationRounds,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { completeValidationPass } from "@/server/engine/validation";
import { openRound, promoteDeferredValidationPasses } from "@/server/engine/validation-rounds";
import { registerValidatorTools } from "@/server/mcp/tools/validator";
import { errText, okJson, type RunTool } from "@/server/mcp/register-tools";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  return socket as never as WebSocket;
}

interface Response {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}
type Handler = (
  input: Record<string, string | boolean | string[]>,
  extra?: { requestId: string },
) => Promise<Response>;

interface ToolMeta {
  entityRef?: { kind: string; validationId?: string; ref?: string };
}
function isWithMeta(value: unknown): value is { data: unknown; meta: ToolMeta } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { _brand?: string })._brand === "__unc_with_meta__"
  );
}
let lastMeta: ToolMeta | null = null;

function handlersFor(db: TestDb, session: ReturnType<typeof buildMcpSession>) {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _meta: object, handler: Handler) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  // The real runner unwraps the `withEntityRef` sentinel and routes its meta
  // to the tool-call event; here the meta is kept so a test can assert it.
  const runTool: RunTool = async (_name, _input, fn) => {
    try {
      const value = (await fn()) as unknown;
      if (isWithMeta(value)) {
        lastMeta = value.meta;
        return okJson(value.data as never);
      }
      lastMeta = null;
      return okJson(value as never);
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
  registerValidatorTools(server, db, session, runTool);
  return handlers;
}

async function setupRunningPass(db: TestDb) {
  const scaffold = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "working" });
  const topology = await createValidatorTopology(db, scaffold, { freezeExecution: true, count: 1 });
  const result = await seedSubmittedResultV2(db, scaffold.taskId);
  const opened = await openRound(db, {
    target: {
      kind: "result",
      taskId: scaffold.taskId,
      resultId: result.resultId,
      attemptId: result.attemptId,
    },
    requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
    passes: [
      { roleSlug: topology.validators[0]?.roleName, assignment: "Review", purpose: "fresh" },
    ],
  });
  const validator = topology.validators[0]?.agent;
  if (!validator || !opened.validations[0]) throw new Error("validator fixture missing");
  return { scaffold, topology, result, opened, validator };
}

function parse(response: Response) {
  return JSON.parse(response.content[0]?.text ?? "{}") as Record<string, string>;
}

function required(response: Response | undefined): Response {
  if (response === undefined) throw new Error("validator tool handler missing");
  return response;
}

/**
 * The 811/812 shape: while the validator runs its pass, a newer round on
 * another task names it twice more. One row is the refused repair
 * (`unavailable`, no todo, cancelled round); the other is a repair waiting for
 * it (`queued`, open todo, generation 0).
 */
async function seedNewerRowsNamingValidator(
  db: TestDb,
  fixture: Awaited<ReturnType<typeof setupRunningPass>>,
) {
  const other = await scaffoldTask(db, {
    accountId: fixture.scaffold.accountId,
    userId: fixture.scaffold.userId,
    taskNumber: 2,
    taskSlug: "other",
    taskStatus: "running",
  });
  await db
    .update(tasks)
    .set({
      ...(await fixtureCodePin(db, fixture.scaffold.projectId)),
      projectId: fixture.scaffold.projectId,
    })
    .where(eq(tasks.id, other.taskId));
  const scaffold = { ...other, projectId: fixture.scaffold.projectId };
  const role = fixture.topology.validators[0];
  if (!role) throw new Error("validator role fixture missing");
  const pass = {
    kind: "result" as const,
    validatorAgentId: fixture.validator.id,
    validatorExecutionGeneration: 0,
    requestedRoleId: role.roleId,
    requestedRoleSlug: role.roleName,
    purpose: "reverify" as const,
    isReverification: true,
    requesterKind: "system" as const,
    requestedByAgentId: other.coordinator.id,
    requesterTaskId: other.taskId,
  };
  const refusedTarget = await seedSubmittedResultV2(db, other.taskId);
  const refused = await seedValidationRound(db, scaffold, {
    target: { targetKind: "result", ...refusedTarget },
    status: "cancelled",
    passes: [
      {
        ...pass,
        status: "unavailable",
        unavailableCode: "original_reviewer_unavailable",
        unavailableReason: "validator already running or queued",
      },
    ],
  });
  const queued = await seedValidationRound(db, scaffold, {
    target: { targetKind: "result", ...refusedTarget },
    passes: [{ ...pass, status: "queued" }],
  });
  const queuedId = queued.passes[0]?.id ?? "";
  const todoId = `todo-${queuedId}`;
  await db.insert(todos).values({
    id: todoId,
    taskId: other.taskId,
    seq: 1,
    content: "Re-verify",
    kind: "question",
    targetType: "agent",
    targetAgentId: fixture.validator.id,
  });
  await db
    .update(validations)
    .set({ assignmentTodoId: todoId })
    .where(eq(validations.id, queuedId));
  return { refusedId: refused.passes[0]?.id ?? "", queuedId, todoId };
}

describe("validator authority with newer rows naming the validator", () => {
  it("keeps the running pass authoritative over a newer unavailable and a newer queued row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      const running = fixture.opened.validations[0]?.validationId ?? "";
      await seedNewerRowsNamingValidator(db, fixture);
      const session = buildMcpSession(fixture.scaffold, "worker", { agent: fixture.validator });
      const authority = await loadActiveValidatorAuthority(db, session);
      expect(authority?.validation.id).toBe(running);
      const handlers = handlersFor(db, session);
      const report = required(
        await handlers.get("report_finding")?.(
          { severity: "MAJOR", title: "Gap", detail: "Missing case" },
          { requestId: "report-a" },
        ),
      );
      expect(report.isError, JSON.stringify(report.content)).not.toBe(true);
      const complete = required(
        await handlers.get("complete_validation")?.(
          { summary: "Pass A done" },
          { requestId: "complete-a" },
        ),
      );
      expect(complete.isError).not.toBe(true);
      const [pass] = await db.select().from(validations).where(eq(validations.id, running));
      expect(pass).toMatchObject({ status: "completed", result: "Pass A done" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("promotes the queued repair on completion and replays the first completion by its command", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      const first = fixture.opened.validations[0]?.validationId ?? "";
      const seeded = await seedNewerRowsNamingValidator(db, fixture);
      const session = buildMcpSession(fixture.scaffold, "worker", { agent: fixture.validator });
      const handlers = handlersFor(db, session);
      const done = required(
        await handlers.get("complete_validation")?.(
          { summary: "First pass done" },
          { requestId: "complete-first" },
        ),
      );
      expect(done.isError).not.toBe(true);
      const [afterDone] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, seeded.queuedId));
      expect(afterDone?.status).toBe("running");
      const promotion = await promoteDeferredValidationPasses(db, fixture.validator.id);
      expect(promotion.promoted).toEqual([]);

      const report = required(
        await handlers.get("report_finding")?.(
          { severity: "MINOR", title: "Repair note", detail: "Looks fixed" },
          { requestId: "report-repair" },
        ),
      );
      expect(report.isError, JSON.stringify(report.content)).not.toBe(true);
      const [repairFinding] = await db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.validationId, seeded.queuedId));
      expect(repairFinding?.title).toBe("Repair note");

      const replay = required(
        await handlers.get("complete_validation")?.(
          { summary: "First pass done" },
          { requestId: "complete-first" },
        ),
      );
      expect(replay.isError).not.toBe(true);
      expect(parse(replay).validationId).toBe(first);
      const [repair] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, seeded.queuedId));
      expect(repair).toMatchObject({ status: "running", result: null });

      const second = required(
        await handlers.get("complete_validation")?.(
          { summary: "Repair verified" },
          { requestId: "complete-repair" },
        ),
      );
      expect(second.isError).not.toBe(true);
      expect(parse(second).validationId).toBe(seeded.queuedId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("validator finding tools", () => {
  it("publishes validation slice invalidation after completing a pass without an owner cursor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      const boundary = productionTaskEntityMutationBoundary(db);
      await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, fixture.scaffold.taskId)),
        fixture.scaffold.taskId,
      );
      const [before] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, fixture.scaffold.taskId))
        .limit(1);
      const socket = new MockWebSocket();
      registerUiTaskSubscriber(fixture.scaffold.taskId, asWs(socket), "verbose", {
        membershipId: fixture.scaffold.membershipId,
        accountId: fixture.scaffold.accountId,
        userId: fixture.scaffold.userId,
        projectId: fixture.scaffold.projectId,
      });

      await completeValidationPass(db, {
        validationId: fixture.opened.validations[0]?.validationId ?? "",
        todoId: fixture.opened.validations[0]?.todoId ?? "",
        summary: "No findings.",
        senderAgentId: fixture.validator.id,
        senderWire: fixture.validator.wireName,
        commandId: "validation-live-publication",
      });

      const [after] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, fixture.scaffold.taskId))
        .limit(1);
      expect(after?.version).toBeGreaterThan(before?.version ?? 0);
      const frame = socket.sentMessages
        .map((message) => JSON.parse(message) as { type?: string; lazySlices?: string[] })
        .find((message) => message.type === "TaskEntityChanged");
      expect(frame?.lazySlices).toEqual(
        expect.arrayContaining(["todos", "results", "validation", "validationTargets"]),
      );
    } finally {
      resetUiHubForTests();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "publishes incremental findings with needs_decision %s and completes the pass",
    async (needsDecision) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await setupRunningPass(db);
        const handlers = handlersFor(
          db,
          buildMcpSession(fixture.scaffold, "worker", { agent: fixture.validator }),
        );
        expect([...handlers.keys()]).toEqual([
          "report_finding",
          "update_finding",
          "complete_validation",
        ]);
        const [beforeReport] = await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, fixture.scaffold.taskId));
        const report = await handlers.get("report_finding")?.(
          {
            severity: "MINOR",
            title: "Advice",
            detail: "Optional cleanup",
            needs_decision: needsDecision,
          },
          { requestId: "report-1" },
        );
        expect(report?.isError).not.toBe(true);
        expect(parse(required(report)).ref).toMatch(/\/validation\/\d+\/1$/);
        const [afterReport] = await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, fixture.scaffold.taskId));
        expect(afterReport?.version).toBeGreaterThan(beforeReport?.version ?? 0);
        expect((await db.select().from(validationFindings))[0]?.decisionStatus).toBe(
          needsDecision ? "suggested" : "none",
        );
        // The write names its pass, so the tool-call event publishes
        // `validationChanged` and the snapshot's validation slice refreshes;
        // its `ref` is the created finding, which the transcript row opens.
        expect(lastMeta?.entityRef).toEqual({
          kind: "validation",
          validationId: fixture.opened.validations[0]?.validationId,
          ref: parse(required(report)).ref,
        });
        const complete = await handlers.get("complete_validation")?.(
          { summary: "Review complete" },
          { requestId: "complete-1" },
        );
        expect(complete?.isError).not.toBe(true);
        const [pass] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, fixture.opened.validations[0]?.validationId ?? ""));
        expect(pass).toMatchObject({
          status: "completed",
          result: "Review complete",
        });
        // The completion row opens its pass by canonical ref.
        expect(lastMeta?.entityRef).toMatchObject({ kind: "validation", validationId: pass?.id });
        expect(lastMeta?.entityRef?.ref).toMatch(
          new RegExp(`/validation/${String(pass?.number)}$`),
        );
        // Advice and suggestions both wait on the coordinator's decision.
        const [finding] = await db.select().from(validationFindings);
        expect(finding).toMatchObject({ status: "open", closedReason: null });
        const [delivery] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(
              pendingAgentInputs.notificationId,
              `validation-round:${fixture.opened.roundId}:settlement`,
            ),
          );
        expect(delivery?.payload).toContain("Advice");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("replays a crash after settlement into exactly one delivery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      await expect(
        completeValidationPass(
          db,
          {
            validationId: fixture.opened.validations[0]?.validationId ?? "",
            todoId: fixture.opened.validations[0]?.todoId ?? "",
            summary: "Settled before crash",
            senderAgentId: fixture.validator.id,
            senderWire: fixture.validator.wireName,
            commandId: "crash-completion",
          },
          {
            afterCommitBeforeDelivery: () => {
              throw new Error("injected crash");
            },
          },
        ),
      ).rejects.toThrow("injected crash");
      const deliveries = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(
            pendingAgentInputs.notificationId,
            `validation-round:${fixture.opened.roundId}:settlement`,
          ),
        );
      expect(deliveries).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits the spawn owner with a settlement addressed to a coordinator that has no process", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      const handlers = handlersFor(
        db,
        buildMcpSession(fixture.scaffold, "worker", { agent: fixture.validator }),
      );
      // A MAJOR finding returns the task to execute on settlement, where the
      // coordinator is allowed a process again.
      await handlers.get("report_finding")?.(
        { severity: "MAJOR", title: "Blocking", detail: "Must fix" },
        { requestId: "report-major" },
      );
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, fixture.scaffold.coordinator.id));

      const complete = await handlers.get("complete_validation")?.(
        { summary: "Changes required" },
        { requestId: "complete-dead-coordinator" },
      );
      expect(complete?.isError).not.toBe(true);

      const [coordinator] = await db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, fixture.scaffold.coordinator.id));
      const [delivery] = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          eq(
            pendingAgentInputs.notificationId,
            `validation-round:${fixture.opened.roundId}:settlement`,
          ),
        );
      expect(delivery?.dispatchClaimedAt).toBeNull();
      const requests = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, fixture.scaffold.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
          ),
        );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.target).toBe(
        `${String(fixture.scaffold.coordinator.id)}:${String(coordinator?.executionGeneration ?? -1)}`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits a spawn owner for a settlement while the coordinator is in assess", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      const handlers = handlersFor(
        db,
        buildMcpSession(fixture.scaffold, "worker", { agent: fixture.validator }),
      );
      await db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, fixture.scaffold.coordinator.id));

      const complete = await handlers.get("complete_validation")?.(
        { summary: "Looks good" },
        { requestId: "complete-in-assess" },
      );
      expect(complete?.isError).not.toBe(true);

      const [coordinator] = await db
        .select({ executionGeneration: agents.executionGeneration })
        .from(agents)
        .where(eq(agents.id, fixture.scaffold.coordinator.id));
      const requests = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, fixture.scaffold.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
          ),
        );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.target).toBe(
        `${String(fixture.scaffold.coordinator.id)}:${String(coordinator?.executionGeneration ?? -1)}`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a blank completion summary", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await setupRunningPass(db);
      const handlers = handlersFor(
        db,
        buildMcpSession(fixture.scaffold, "worker", { agent: fixture.validator }),
      );
      const response = await handlers.get("complete_validation")?.(
        { summary: "   " },
        { requestId: "blank" },
      );
      expect(parse(required(response)).error).toMatch(/summary is required/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["resolved", "still_present"] as const)(
    "publishes the explicit %s re-verification outcome after refusing a missing outcome",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "working",
        });
        const topology = await createValidatorTopology(db, scaffold, {
          freezeExecution: true,
          count: 1,
        });
        const result = await seedSubmittedResultV2(db, scaffold.taskId, { attemptNumber: 2 });
        const old = await seedValidationRound(db, scaffold, {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptIds[0] ?? result.attemptId,
          },
          status: "settled",
          passes: [
            {
              kind: "result",
              status: "completed",
              validatorAgentId: topology.validators[0]?.agent.id,
              requestedRoleId: topology.validators[0]?.roleId ?? "",
              requestedRoleSlug: topology.validators[0]?.roleName ?? "",
              purpose: "fresh",
              isReverification: false,
              requesterKind: "system",
            },
          ],
        });
        const finding = await seedValidationFinding(db, scaffold, {
          validationId: old.passes[0]?.id ?? "",
          decision: "fix",
          decisionStatus: "resolved",
        });
        const opened = await openRound(db, {
          target: {
            kind: "result",
            taskId: scaffold.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          },
          requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
          passes: [
            {
              roleSlug: topology.validators[0]?.roleName,
              assignment: "Reverify",
              purpose: "reverify",
              reverifyValidationId: old.passes[0]?.id ?? "",
              lineageRootFindingIds: [finding.findingId],
            },
          ],
        });
        const validator = topology.validators[0]?.agent;
        if (!validator) throw new Error("validator missing");
        const handlers = handlersFor(db, buildMcpSession(scaffold, "worker", { agent: validator }));
        const missing = await handlers.get("complete_validation")?.(
          { summary: "Done" },
          { requestId: "missing" },
        );
        expect(parse(required(missing)).error).toMatch(
          /missing re-verification outcomes: unc:\/\//,
        );
        const [row] = await db
          .select()
          .from(validations)
          .where(eq(validations.id, old.passes[0]?.id ?? ""));
        const ref = `unc://${scaffold.projectSlug}/validation/${String(row?.number ?? 0)}/1`;
        const [beforeUpdate] = await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, scaffold.taskId));
        const update = await handlers.get("update_finding")?.(
          { ref, outcome, detail: outcome === "resolved" ? "Gone" : "Still present" },
          { requestId: "resolve" },
        );
        expect(update?.isError).not.toBe(true);
        const [afterUpdate] = await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, scaffold.taskId));
        expect(afterUpdate?.version).toBeGreaterThan(beforeUpdate?.version ?? 0);
        if (outcome === "still_present")
          expect(parse(required(update)).successor_ref).toMatch(/\/validation\/\d+\/1$/);
        const complete = await handlers.get("complete_validation")?.(
          { summary: "Done" },
          { requestId: "done" },
        );
        expect(complete?.isError).not.toBe(true);
        expect(opened.validations).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rejects an updater who is neither reporter nor assigned re-verifier, and rejects a closed finding", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        taskStatus: "running",
        coordinatorState: "working",
      });
      const topology = await createValidatorTopology(db, scaffold, {
        freezeExecution: true,
        count: 2,
      });
      const reporter = topology.validators[0];
      const other = topology.validators[1];
      if (!reporter || !other) throw new Error("validator fixture missing");
      const result = await seedSubmittedResultV2(db, scaffold.taskId, { attemptNumber: 2 });
      const old = await seedValidationRound(db, scaffold, {
        target: {
          targetKind: "result",
          resultId: result.resultId,
          attemptId: result.attemptIds[0] ?? result.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            validatorAgentId: reporter.agent.id,
            requestedRoleId: reporter.roleId,
            requestedRoleSlug: reporter.roleName,
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const finding = await seedValidationFinding(db, scaffold, {
        validationId: old.passes[0]?.id ?? "",
        decision: "fix",
        decisionStatus: "resolved",
      });
      const opened = await openRound(db, {
        target: {
          kind: "result",
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
        passes: [{ roleSlug: other.roleName, assignment: "Fresh", purpose: "fresh" }],
      });
      const handlers = handlersFor(db, buildMcpSession(scaffold, "worker", { agent: other.agent }));
      const [reportingPass] = await db
        .select()
        .from(validations)
        .where(eq(validations.id, old.passes[0]?.id ?? ""));
      const ref = `unc://${scaffold.projectSlug}/validation/${String(reportingPass?.number ?? 0)}/1`;
      const unauthorized = await handlers.get("update_finding")?.(
        { ref, outcome: "resolved", detail: "No longer present" },
        { requestId: "unauthorized" },
      );
      expect(parse(required(unauthorized)).error).toMatch(/not assigned to this validation pass/);
      await db
        .update(validationFindings)
        .set({
          reverifyValidationId: opened.validations[0]?.validationId,
          status: "closed",
          closedReason: "resolved",
          closedAt: new Date(),
        })
        .where(eq(validationFindings.id, finding.findingId));
      const closed = await handlers.get("update_finding")?.(
        { ref, outcome: "resolved", detail: "Already closed" },
        { requestId: "closed" },
      );
      expect(parse(required(closed)).error).toMatch(/closed or rejected/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each(["completed", "round_cancelled", "generation", "stale_target"])(
    "rejects a pinned report after %s authority changes",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await setupRunningPass(db);
        const session = buildMcpSession(f.scaffold, "worker", { agent: f.validator });
        const authority = await loadActiveValidatorAuthority(db, session);
        if (!authority) throw new Error("missing authority");
        const binding = validatorPassBinding(authority);
        if (change === "completed")
          await db
            .update(validations)
            .set({ status: "completed" })
            .where(eq(validations.id, binding.validationId));
        if (change === "round_cancelled")
          await db
            .update(validationRounds)
            .set({ status: "cancelled" })
            .where(eq(validationRounds.id, binding.roundId));
        if (change === "generation")
          await db
            .update(agents)
            .set({ executionGeneration: 1 })
            .where(eq(agents.id, f.validator.id));
        if (change === "stale_target")
          await db
            .update(taskResults)
            .set({ currentAttemptId: null })
            .where(eq(taskResults.id, f.result.resultId));
        await expect(
          reportFinding(db, {
            validationId: binding.validationId,
            binding,
            callerAgentId: f.validator.id,
            commandId: "bound-report",
            severity: "MAJOR",
            title: "Pinned report",
          }),
        ).rejects.toThrow(/stale|no longer open/);
        expect(await db.select().from(validationFindings)).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
