import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { fixtureCodePin } from "../helpers/fixtures";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/* eslint-disable @typescript-eslint/no-restricted-types -- captured MCP callbacks are narrowed at the registrar boundary */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, asc, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  documentProposals,
  documents,
  resultAttempts,
  resultInputInvalidationIntents,
  runtimes,
  taskAttachments,
  taskResults,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { drainResultInputInvalidationIntents } from "@/server/engine/results/input-invalidation-intents";
import { acceptResultAttemptInTransaction } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { openRound } from "@/server/engine/validation-rounds";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  registerDocumentHybridTools,
  registerDocumentProposalTools,
} from "@/server/mcp/tools/documents";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  scaffoldTaskView,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

type Handler = (
  input: Record<string, JsonValue>,
  extra: { requestId: string },
) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;

function captureServer(): { server: McpServer; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { server, handlers };
}

const passthroughRunTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);

function fencedRunner(db: AppDb, session: ResolvedMcpSession): RunMutationTool {
  return async (name, _input, fn, options) => {
    try {
      return okJson(
        (await withRuntimeMcpMutationFence(db, session, name, fn, options)) as JsonValue,
      );
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
}

const unusedIoRunner: RunRuntimeIoMutationTool = () =>
  Promise.reject(new Error("proposal tests must not use provider I/O"));

function handler(handlers: Map<string, Handler>, name: string): Handler {
  const found = handlers.get(name);
  if (!found) throw new Error(`${name} was not registered`);
  return found;
}

function resultRef(response: Awaited<ReturnType<Handler>>): string {
  expect(response.isError).toBeUndefined();
  const parsed = JSON.parse(response.content[0]?.text ?? "{}") as { result_ref?: string };
  if (!parsed.result_ref) throw new Error("proposal result_ref missing");
  return parsed.result_ref;
}

function expectNotDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

describePostgres("document proposal invalidation lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let actor: PostgresSession;
  let submitter: PostgresSession;
  let writer: PostgresSession;
  const actorLog: string[] = [];
  let taskNumber = 28_600;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "document-proposal-invalidation",
      schema: { kind: "app" },
    });
    seed = await env.session("proposal seeder");
    holder = await env.session("proposal lock holder");
    actor = await env.session("proposal MCP actor", {
      onQuery: (query) => actorLog.push(query),
    });
    submitter = await env.session("Result submitter");
    writer = await env.session("human document writer");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  beforeEach(() => {
    actorLog.length = 0;
  });

  async function runtime(accountId: string): Promise<string> {
    const id = `proposal-${ulid().toLowerCase()}`;
    await seed.db.insert(runtimes).values({
      id,
      accountId: accountId,
      name: id,
      apiKeyHash: "0".repeat(64),
      status: "disconnected",
      availableAdapters: [],
    });
    return id;
  }

  async function slackFixture(): Promise<{
    scaffold: ScaffoldResult;
    session: ResolvedMcpSession;
    originalRef: string;
    documentId: string;
    createProposal: Handler;
  }> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `proposal-race-${String(taskNumber)}`,
    });
    const integration = await seedSlackIntegration(seed.db, scaffold);
    await bindTaskToSlackConversation(seed.db, scaffold, integration.binding);
    const runtimeId = await runtime(scaffold.accountId);
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, scaffold.coordinator.id));
    const session = buildMcpSession(scaffold, "coordinator", {
      runtimeId,
      isSlackTask: true,
      taskOrigin: "channel",
      taskDeliveryCode: "not_required",
    });
    const original = await createDocumentProposal(
      seed.db,
      session,
      {
        title: "Original proposal",
        body: "Original body.",
        rationale: "Seed the Result item.",
      },
      documentProposalMutationCommand(session, "create_document", ulid()),
    );
    const [source] = await seed.db
      .select({ documentId: documentProposals.documentId })
      .from(documentProposals)
      .where(eq(documentProposals.taskId, scaffold.taskId))
      .orderBy(asc(documentProposals.createdAt))
      .limit(1);
    if (!source) throw new Error("original proposal row missing");

    const { server, handlers } = captureServer();
    registerDocumentHybridTools(
      server,
      actor.db,
      session,
      passthroughRunTool,
      fencedRunner(actor.db, session),
      unusedIoRunner,
    );
    return {
      scaffold,
      session,
      originalRef: original.result_ref,
      documentId: source.documentId,
      createProposal: handler(handlers, "create_document"),
    };
  }

  async function submit(scaffold: ScaffoldResult, originalRef: string, commandId: string) {
    return commitResultSubmission(submitter.db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId,
        summary: "Submit the original proposal while another proposal races.",
        include: [originalRef],
      },
      repository: null,
    });
  }

  it.each(["proposal-first", "submission-first"] as const)(
    "finishes without deadlock when %s",
    async (order) => {
      const fixture = await slackFixture();
      let proposal: Promise<Awaited<ReturnType<Handler>>> | undefined;
      let submission: ReturnType<typeof submit> | undefined;
      const observed: Promise<PromiseSettledResult<unknown>[]>[] = [];
      let holderOpen = true;
      await holder.query("BEGIN");
      try {
        if (order === "proposal-first") {
          await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [
            fixture.scaffold.projectId,
          ]);
          proposal = fixture.createProposal(
            {
              title: "Racing proposal",
              body: "Racing body.",
              rationale: "Race Result submission.",
            },
            { requestId: ulid() },
          );
          observed.push(Promise.allSettled([proposal]));
          expect(await env.waitUntilBlocked(actor, { operation: proposal })).toContain(holder.pid);
          submission = submit(fixture.scaffold, fixture.originalRef, `proposal-first-${ulid()}`);
          observed.push(Promise.allSettled([submission]));
          // Canvas prelocks serialize the proposal and Result roots before projects.
          expect(await env.waitUntilBlocked(submitter, { operation: submission })).toContain(
            actor.pid,
          );
        } else {
          await holder.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [
            fixture.documentId,
          ]);
          submission = submit(fixture.scaffold, fixture.originalRef, `submission-first-${ulid()}`);
          observed.push(Promise.allSettled([submission]));
          expect(await env.waitUntilBlocked(submitter, { operation: submission })).toContain(
            holder.pid,
          );
          proposal = fixture.createProposal(
            {
              title: "Racing proposal",
              body: "Racing body.",
              rationale: "Race Result submission.",
            },
            { requestId: ulid() },
          );
          observed.push(Promise.allSettled([proposal]));
          expect(await env.waitUntilBlocked(actor, { operation: proposal })).toContain(
            submitter.pid,
          );
        }

        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([proposal, submission]);
        for (const outcome of settled) expectNotDeadlock(outcome);
        if (settled[0].status !== "fulfilled") throw settled[0].reason;
        resultRef(settled[0].value);
        if (settled[1].status !== "fulfilled") throw settled[1].reason;

        const [current] = await seed.db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, settled[1].value.attemptId));
        expect(current?.state).toBe(order === "proposal-first" ? "submitted" : "invalidated");

        const fenceCommit = actorLog.indexOf("commit");
        expect(fenceCommit).toBeGreaterThan(-1);
        expect(actorLog.slice(fenceCommit + 1).some((query) => query.startsWith("select"))).toBe(
          true,
        );
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.all(observed);
      }
    },
    30_000,
  );

  it("retries when a parent-validator round opens after prelock discovery, then cancels it", async () => {
    taskNumber += 1;
    const goal = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `proposal-goal-${String(taskNumber)}`,
    });
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal" });
    const validatorRuntime = await createTestRuntime(seed.db, { accountId: goal.accountId });
    await connectTestRuntime(seed.db, validatorRuntime.runtimeId);
    const topology = await createValidatorTopology(seed.db, goal, {
      count: 1,
      runtimeIds: [validatorRuntime.runtimeId],
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("parent validator missing");

    const childId = ulid();
    taskNumber += 1;
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: childId,
        projectId: goal.projectId,
        ...(await fixtureCodePin(seed.db, goal.projectId)),
        number: taskNumber,
        slug: `proposal-child-${String(taskNumber)}`,
        title: "Proposal child",
        content: "Create a reviewed document.",
        workflowId: goal.workflowId,
        createdBy: goal.userId,
        goalTaskId: goal.taskId,
        parentTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: childId },
    });
    await installLegacyTaskStatusPreset(seed.db, childId, "running");
    const submitted = await seedSubmittedGoalChildResult(seed.db, childId);
    const child = await scaffoldTaskView(seed.db, goal, childId);
    const runtimeId = await runtime(goal.accountId);
    await seed.db
      .update(agents)
      .set({ state: "working", runtimeId })
      .where(eq(agents.id, child.coordinator.id));
    const session = buildMcpSession(child, "coordinator", { runtimeId });
    const { server, handlers } = captureServer();
    registerDocumentProposalTools(server, session, fencedRunner(actor.db, session));
    const createProposal = handler(handlers, "create_document");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [childId]);
    const opening = openRound(seed.db, {
      target: {
        kind: "result",
        taskId: childId,
        resultId: submitted.result_id,
        attemptId: submitted.attempt_id,
      },
      requester: {
        kind: "goalie",
        validatorOwnerTaskId: goal.taskId,
        requesterTaskId: goal.taskId,
        requestedByAgentId: goal.coordinator.id,
      },
      passes: [{ assignment: "Review the child Result." }],
    });
    expect(await env.waitUntilBlocked(seed)).toContain(holder.pid);
    const proposal = createProposal(
      {
        title: "Late reviewed proposal",
        body: "Late body.",
        rationale: "Invalidate the child Result.",
      },
      { requestId: ulid() },
    );
    expect(await env.waitUntilBlocked(actor)).not.toHaveLength(0);

    let holderOpen = true;
    try {
      await holder.query("COMMIT");
      holderOpen = false;
      const opened = await opening;
      const proposalResult = await proposal;
      resultRef(proposalResult);

      expect(actorLog.filter((query) => query === "begin").length).toBeGreaterThanOrEqual(2);
      expect(
        (
          await seed.db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attempt_id))
        )[0]?.state,
      ).toBe("invalidated");
      expect(
        (
          await seed.db
            .select({ status: validationRounds.status })
            .from(validationRounds)
            .where(eq(validationRounds.id, opened.roundId))
        )[0]?.status,
      ).toBe("cancelled");
      expect(
        await seed.db
          .select({ status: validations.status })
          .from(validations)
          .where(and(eq(validations.roundId, opened.roundId), eq(validations.status, "cancelled"))),
      ).toHaveLength(1);
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await Promise.allSettled([opening, proposal]);
    }
  }, 30_000);

  it.each(["save-first", "submission-first"] as const)(
    "serializes a human save and Result submission without deadlock when %s",
    async (order) => {
      taskNumber += 1;
      const scaffold = await scaffoldTask(seed.db, {
        withWorker: false,
        taskNumber,
        taskSlug: `human-save-race-${String(taskNumber)}`,
      });
      await updateTaskPolicy(seed.db, scaffold.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      const document = await createDocumentAsHuman(
        seed.db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "library",
          title: "Racing human document",
          kind: "general",
          body: "Revision one.",
          rationale: "Create the race target.",
        },
      );
      await grantDocumentAttachmentAsHuman(
        seed.db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          taskId: scaffold.taskId,
          documentId: document.id,
          revisionId: document.revision.id,
          role: "reference",
          agentAccess: "edit",
        },
      );
      const save = () =>
        saveDocumentAsHuman(
          writer.db,
          { projectId: scaffold.projectId, userId: scaffold.userId },
          {
            documentId: document.id,
            version: document.version,
            title: document.title,
            kind: document.kind,
            body: "Revision two.",
            rationale: "Race Result submission.",
          },
        );
      const submitRevision = (ref: string) =>
        commitResultSubmission(submitter.db, {
          taskId: scaffold.taskId,
          projectId: scaffold.projectId,
          coordinatorAgentId: scaffold.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: `human-save-race-${order}-${ulid()}`,
            summary: "Freeze the document while its next revision races.",
            include: [ref],
          },
          repository: null,
        });

      await holder.query("BEGIN");
      let saving: ReturnType<typeof save>;
      let submission: ReturnType<typeof submitRevision>;
      if (order === "save-first") {
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
        saving = save();
        expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
        const [advanced] = await seed.db
          .select({
            seq: documents.seq,
            version: documents.version,
            revisionId: documents.currentRevisionId,
          })
          .from(documents)
          .where(eq(documents.id, document.id));
        if (advanced?.version !== 2 || advanced.revisionId === null) {
          throw new Error("human save did not commit before its drain");
        }
        await seed.db
          .update(taskAttachments)
          .set({ consumedRevisionId: advanced.revisionId })
          .where(
            and(
              eq(taskAttachments.taskId, scaffold.taskId),
              eq(taskAttachments.documentId, document.id),
            ),
          );
        submission = submitRevision(
          `unc://${scaffold.projectSlug}/document/${String(advanced.seq)}-${String(advanced.version)}`,
        );
        expect(await env.waitUntilBlocked(submitter)).not.toHaveLength(0);
      } else {
        await holder.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [document.id]);
        submission = submitRevision(document.resultRef);
        expect(await env.waitUntilBlocked(submitter)).toContain(holder.pid);
        saving = save();
        expect(await env.waitUntilBlocked(writer)).not.toHaveLength(0);
      }

      let holderOpen = true;
      try {
        await holder.query("COMMIT");
        holderOpen = false;
        const settled = await Promise.allSettled([saving, submission]);
        for (const outcome of settled) expectNotDeadlock(outcome);
        if (settled[0].status !== "fulfilled") throw settled[0].reason;
        if (settled[1].status !== "fulfilled") throw settled[1].reason;
        expect(
          (
            await seed.db
              .select({ state: resultAttempts.state })
              .from(resultAttempts)
              .where(eq(resultAttempts.id, settled[1].value.attemptId))
          )[0]?.state,
        ).toBe(order === "save-first" ? "submitted" : "invalidated");
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.allSettled([saving, submission]);
      }
    },
    30_000,
  );

  it("finishes a proposal update racing a human revision and drains the invalidation", async () => {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `proposal-update-save-${String(taskNumber)}`,
    });
    const integration = await seedSlackIntegration(seed.db, scaffold);
    await bindTaskToSlackConversation(seed.db, scaffold, integration.binding);
    const runtimeId = await runtime(scaffold.accountId);
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, scaffold.coordinator.id));
    const session = buildMcpSession(scaffold, "coordinator", {
      runtimeId,
      isSlackTask: true,
      taskOrigin: "channel",
      taskDeliveryCode: "not_required",
    });
    const actorIdentity = { projectId: scaffold.projectId, userId: scaffold.userId };
    const document = await createDocumentAsHuman(seed.db, actorIdentity, {
      placement: "library",
      title: "Proposal update race",
      kind: "general",
      body: "Revision one.",
      rationale: "Create the shared update target.",
    });
    await grantDocumentAttachmentAsHuman(seed.db, actorIdentity, {
      taskId: scaffold.taskId,
      documentId: document.id,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    const original = await updateDocumentProposal(
      seed.db,
      session,
      {
        ref: document.resultRef,
        body: "Original proposal body.",
        rationale: "Seed the submitted proposal.",
      },
      documentProposalMutationCommand(session, "update_document", ulid()),
    );
    const submitted = await commitResultSubmission(seed.db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `proposal-update-race-result-${ulid()}`,
        summary: "Submit the original update proposal.",
        include: [original.result_ref],
      },
      repository: null,
    });
    const { server, handlers } = captureServer();
    registerDocumentHybridTools(
      server,
      actor.db,
      session,
      passthroughRunTool,
      fencedRunner(actor.db, session),
      unusedIoRunner,
    );
    const updateProposal = handler(handlers, "update_document");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM documents WHERE id = $1 FOR UPDATE", [document.id]);
    const proposing = updateProposal(
      {
        ref: original.result_ref,
        body: "Racing proposal body.",
        rationale: "Revise the submitted proposal.",
      },
      { requestId: ulid() },
    );
    expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
    const saving = saveDocumentAsHuman(writer.db, actorIdentity, {
      documentId: document.id,
      version: document.version,
      title: document.title,
      kind: document.kind,
      body: "Racing human revision.",
      rationale: "Race the proposal update.",
    });
    expect(await env.waitUntilBlocked(writer)).not.toHaveLength(0);

    let holderOpen = true;
    try {
      await holder.query("COMMIT");
      holderOpen = false;
      const settled = await Promise.allSettled([proposing, saving]);
      for (const outcome of settled) expectNotDeadlock(outcome);
      if (settled[0].status !== "fulfilled") throw settled[0].reason;
      resultRef(settled[0].value);
      if (settled[1].status !== "fulfilled") throw settled[1].reason;
      expect(
        (
          await seed.db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, submitted.attemptId))
        )[0]?.state,
      ).toBe("invalidated");
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await Promise.allSettled([proposing, saving]);
    }
  }, 30_000);

  it("holds the frozen document through acceptance so a human save waits for commit", async () => {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `accept-human-save-${String(taskNumber)}`,
    });
    await updateTaskPolicy(seed.db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const actorIdentity = { projectId: scaffold.projectId, userId: scaffold.userId };
    const document = await createDocumentAsHuman(seed.db, actorIdentity, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Acceptance cursor lock",
      kind: "general",
      body: "Revision one.",
      rationale: "Create the acceptance race target.",
    });
    const submitted = await commitResultSubmission(seed.db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `accept-human-save-result-${ulid()}`,
        summary: "Freeze the document before acceptance.",
        include: [document.resultRef],
      },
      repository: null,
    });
    const gated = barrier();
    const resume = barrier();
    const accepting = actor.db.transaction((tx) =>
      acceptResultAttemptInTransaction(
        tx,
        {
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          decision: "accept",
          commandId: `accept-human-save-${ulid()}`,
        },
        {
          beforeWrite: async () => {
            gated.release();
            await resume.wait;
            return "ready";
          },
        },
      ),
    );
    await gated.wait;
    const saving = saveDocumentAsHuman(writer.db, actorIdentity, {
      documentId: document.id,
      version: document.version,
      title: document.title,
      kind: document.kind,
      body: "Revision two after acceptance.",
      rationale: "Wait for the acceptance cursor lock.",
    });
    expect(await env.waitUntilBlocked(writer)).toContain(actor.pid);
    resume.release();

    const settled = await Promise.allSettled([accepting, saving]);
    for (const outcome of settled) expectNotDeadlock(outcome);
    if (settled[0].status !== "fulfilled") throw settled[0].reason;
    if (settled[1].status !== "fulfilled") throw settled[1].reason;
    expect(
      (
        await seed.db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId))
      )[0]?.state,
    ).toBe("accepted");
    expect(settled[1].value.version).toBe(2);
  }, 30_000);

  it("makes a human save wait for a submission that read the prior revision", async () => {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `submit-human-save-${String(taskNumber)}`,
    });
    await updateTaskPolicy(seed.db, scaffold.taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const actorIdentity = { projectId: scaffold.projectId, userId: scaffold.userId };
    // A library document: saving a task-placement document already waits on
    // the submitter's task lock, which hides the race.
    const document = await createDocumentAsHuman(seed.db, actorIdentity, {
      placement: "library",
      title: "Submission revision lock",
      kind: "general",
      body: "Revision one.",
      rationale: "Create the submission race target.",
    });
    await grantDocumentAttachmentAsHuman(seed.db, actorIdentity, {
      taskId: scaffold.taskId,
      documentId: document.id,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "read",
    });
    // Supporting-item discovery locks related children's Results FOR SHARE
    // after the explicit refs are read, so a held child Result parks the
    // submission between reading revision one and inserting its items.
    const childId = ulid();
    taskNumber += 1;
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: childId,
        projectId: scaffold.projectId,
        number: taskNumber,
        slug: `submit-human-save-child-${String(taskNumber)}`,
        title: "Related child",
        content: "Hold the submission after its document read.",
        workflowId: scaffold.workflowId,
        createdBy: scaffold.userId,
        relatedTaskId: scaffold.taskId,
        deliveryCode: "not_required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: childId },
    });
    const childResultId = ulid();
    await seed.db.insert(taskResults).values({
      id: childResultId,
      projectId: scaffold.projectId,
      taskId: childId,
      cycle: 1,
      // Clear of the project serial the submission allocates for its own Result.
      number: 90_000,
    });

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM task_results WHERE id = $1 FOR UPDATE", [childResultId]);
    let holderOpen = true;
    const submitting = commitResultSubmission(submitter.db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      coordinatorAgentId: scaffold.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `submit-human-save-result-${ulid()}`,
        summary: "Freeze revision one while a human save races.",
        include: [document.resultRef],
      },
      repository: null,
    });
    let saving: ReturnType<typeof saveDocumentAsHuman> | undefined;
    try {
      expect(await env.waitUntilBlocked(submitter)).toContain(holder.pid);
      saving = saveDocumentAsHuman(writer.db, actorIdentity, {
        documentId: document.id,
        version: document.version,
        title: document.title,
        kind: document.kind,
        body: "Revision two during submission.",
        rationale: "Race the submission's revision read.",
      });
      const saveOutcome = await Promise.race([
        env.waitUntilBlocked(writer, { timeoutMs: 5_000 }),
        saving.then(() => "committed" as const),
      ]);
      // Without the submission's document lock the save commits here, and its
      // drain finds no committed item, so the final state check fails.
      if (saveOutcome !== "committed") expect(saveOutcome).toContain(submitter.pid);

      await holder.query("COMMIT");
      holderOpen = false;
      const settled = await Promise.allSettled([submitting, saving]);
      for (const outcome of settled) expectNotDeadlock(outcome);
      if (settled[0].status !== "fulfilled") throw settled[0].reason;
      if (settled[1].status !== "fulfilled") throw settled[1].reason;
      expect(settled[1].value.version).toBe(2);
      expect(
        (
          await seed.db
            .select({ state: resultAttempts.state })
            .from(resultAttempts)
            .where(eq(resultAttempts.id, settled[0].value.attemptId))
        )[0]?.state,
      ).toBe("invalidated");
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await Promise.allSettled([submitting, saving]);
    }
  }, 30_000);

  it("skips a locked task and backs off its intent when the short lock timeout expires", async () => {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `intent-lock-timeout-${String(taskNumber)}`,
    });
    const intentId = `rii_timeout_${ulid()}`;
    await seed.db.insert(resultInputInvalidationIntents).values({
      id: intentId,
      projectId: scaffold.projectId,
      taskId: scaffold.taskId,
      source: "action_receipt",
      receiptId: `receipt-${ulid()}`,
      dedupeKey: `action-receipt:${ulid()}`,
      availableAt: new Date(0),
    });
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
    const now = new Date();
    const draining = drainResultInputInvalidationIntents(actor.db, { ids: [intentId], now });
    try {
      await expect(draining).resolves.toEqual({
        claimed: 1,
        consumed: 0,
        deferred: 1,
        failed: 0,
      });
      const [intent] = await seed.db
        .select()
        .from(resultInputInvalidationIntents)
        .where(
          and(
            eq(resultInputInvalidationIntents.id, intentId),
            isNull(resultInputInvalidationIntents.consumedAt),
          ),
        );
      expect(intent).toMatchObject({ attempts: 1 });
      expect(intent?.lastError).toBe("Internal server error");
      expect(intent?.availableAt).toEqual(new Date(now.getTime() + 2_000));
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([draining]);
    }
  }, 30_000);
});
