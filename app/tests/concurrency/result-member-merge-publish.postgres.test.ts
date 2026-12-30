import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { contentionRetryClock } from "@/server/db/retry";
import { recordResultDocumentRepairOpened } from "@/server/engine/results/document-repair";
import { seedTerminalPollEvidence } from "../helpers/terminal-poll-evidence";
import { seedCompletedResultPublication } from "../helpers/completed-result-publication";
import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import type { AppDb } from "@/server/db/client";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { seedSlackTaskChannel } from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
import { memoryKinds, memoryStages } from "@/server/db/schema";
import { stageApplyHooks } from "@/server/engine/memory/stage-apply";
import { seedSharedMemory, seedMemoryHeads, stagedWrite } from "../helpers/memory-stage-postgres";
/* eslint-disable @typescript-eslint/no-restricted-types -- settled race results and hook promises stay untyped at the test boundary */
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  RESULT_MERGE_AUTHORITY_LOST_MESSAGE,
  RESULT_MERGE_IN_PROGRESS_MESSAGE,
} from "@/lib/result-command-attempt";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import { setTestDb } from "@/server/db/client";
import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import {
  agents,
  artifacts,
  documentProposals,
  documents,
  members,
  projects,
  resultItems,
  runtimes,
  taskEffects,
  tasks,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  updateDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { settleReservedMemberMerge as acceptAndMergeResult } from "../helpers/member-merge";
import { handleResultMemberMergeEffect } from "@/server/engine/results/member-merge";
import { GitProviderRateLimitedError } from "@/server/git/errors";
import { handleResultDocumentApplyEffect } from "@/server/engine/results/provider-document-application";
import {
  recoverResultDocumentApplication,
  lockDocumentApplicationTask,
  releaseUnstartedResultDocumentApplication,
} from "@/server/engine/results/document-application-owner";
import { type ProviderTerminalIngressInput } from "@/server/engine/results/provider-terminal";
import { PROVIDER_STATUS_UNAVAILABLE } from "@/server/engine/results/repository-evidence";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { pinnedProvider } from "@/server/git/remote-credentials";
import { claimEffects } from "@/server/task-state/effects/claim";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  confirmTestAgentDataRemoval,
  connectTestRuntime,
  createTestRuntime,
} from "../helpers/runtime-fixtures";
import { holdLocks, nowaitProbe } from "../helpers/postgres-lock-probes";
import { lockProjectCoverage } from "@/server/git/remote-connection";
import {
  recordResultDocumentProposalConflict,
  ResultDocumentProposalConflictError,
} from "@/server/engine/results/document-application";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import { seedProviderProposal } from "../helpers/provider-proposal-fixtures";

vi.mock("@/server/engine/memory/embedding/embed", async (original) => ({
  ...(await original<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: readonly string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))),
}));

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/git/remote-credentials", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

function expectNoDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
}

/** Member merge refuses an unreadable provider status before sending the merge. */
const PROVIDER_STATUS_REFUSAL =
  /^PR #\d+ status could not be read from (github|gitlab)( because no runtime is connected)?; the merge was not sent$/;

function rejection(result: PromiseSettledResult<unknown>): string {
  if (result.status === "fulfilled") throw new Error("expected a rejection");
  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

function fulfilled(result: PromiseSettledResult<unknown>): void {
  if (result.status === "rejected") throw result.reason;
}

const RESERVED = "stop after the reservation";
// Identify the locked table and mode, independently of the boundary's selected fields.
const TASK_ROW_LOCK = /^select .+ from "tasks" where .+ for no key update$/;
/** `lockTaskCardRowById`, the task row lock the document application takes first. */
const APPLICATION_TASK_ROW_LOCK =
  /^select (?:"project_id"|"id", "project_id", "card_change_seq", "red_notified_at") from "tasks" where .* for no key update$/;

beforeEach(() => {
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(() => undefined as never);
});

/**
 * Accept-and-merge with publish freezes the publish choice on the member merge
 * command. The provider handoff (`finalizeMatched`) carries it onto the review
 * only while the command is still open. These races pin that a concurrent
 * abandonment and the handoff agree, and that reserve and claim serialize on
 * the task row.
 */
describePostgres("member merge publish races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let taskNumber = 33_100;

  beforeAll(async () => {
    // Submission arms the Slack Result card, which needs a public origin.
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    env = await createPostgresTestEnv({
      label: "result-member-merge-publish",
      schema: { kind: "app" },
    });
    [seed, first, second, holder] = await Promise.all([
      env.session("member merge seeder"),
      env.session("member merge first"),
      env.session("member merge second"),
      env.session("member merge holder"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    setSlackRoutingClientFactory();
    vi.unstubAllEnvs();
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(pinnedProvider).mockReset();
  });
  afterEach(() => {
    delete stageApplyHooks.afterPhaseA;
  });

  /** A published repository Result on a Slack task with one document proposal. */
  async function publishedResult(options: { existingDocument?: boolean } = {}) {
    taskNumber += 1;
    const n = taskNumber;
    const seeded = await scaffoldTask(seed.db, {
      withWorker: false,
      taskNumber: n,
      taskSlug: `member-merge-publish-${String(n)}`,
      coordinatorState: "working",
    });
    const slack = await seedSlackIntegration(seed.db, seeded, {
      integration: { externalWorkspaceId: `T${String(n)}` },
    });
    await bindTaskToSlackConversation(seed.db, seeded, slack.binding);
    await seedSlackTaskChannel(seed.db, seeded, {
      channel: `CMMP${String(n)}`,
      ts: "1700000000.000001",
    });
    await seedVerifiedGitCoordinator(seed.db, seeded);
    await updateTaskPolicy(seed.db, seeded.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const runtime = await createTestRuntime(seed.db, {
      accountId: seeded.accountId,
    });
    const branch = `member-merge-publish-${String(n)}`;
    const submittedHeadSha = n.toString(16).padStart(40, "1").slice(-40);
    await seed.db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, branchName: branch })
      .where(eq(agents.id, seeded.coordinator.id));
    await seed.db.insert(artifacts).values({
      seq: 2,
      id: ulid(),
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: submittedHeadSha, branch, message: "Result head" },
    });

    const session = buildMcpSession(seeded, "coordinator");
    const human = { projectId: seeded.projectId, userId: seeded.userId };
    const existingDocument = options.existingDocument
      ? await createDocumentAsHuman(seed.db, human, {
          placement: "task",
          taskId: seeded.taskId,
          title: "Merged release notes",
          kind: "general",
          body: "Release notes before review.",
          rationale: "Seed the publication proposal base.",
        })
      : undefined;
    const created = existingDocument
      ? await updateDocumentProposal(
          seed.db,
          session,
          {
            ref: existingDocument.resultRef,
            body: "Apply only after the repository merge.",
            rationale: "Ship the reviewed repository and document together.",
          },
          documentProposalMutationCommand(session, "update_document", 1),
        )
      : await createDocumentProposal(
          seed.db,
          session,
          {
            title: "Merged release notes",
            kind: "general",
            body: "Apply only after the repository merge.",
            rationale: "Ship the reviewed repository and document together.",
          },
          documentProposalMutationCommand(session, "create_document", 1),
        );
    const parsed = parseDocumentTaskRefSource(created.result_ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
    const [document] = await seed.db
      .select({ id: documents.id })
      .from(documents)
      .innerJoin(documentProposals, eq(documentProposals.documentId, documents.id))
      .where(
        and(eq(documents.projectId, seeded.projectId), eq(documents.seq, parsed.documentSequence)),
      );
    if (!document) throw new Error("proposal document missing");

    const attempt = await commitResultSubmission(seed.db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      coordinatorAgentId: seeded.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: {
        commandId: `submit-${String(n)}`,
        summary: "Published Result",
        include: [created.result_ref],
      },
      repository: {
        kind: "repository_snapshot",
        branch,
        headSha: submittedHeadSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    const [item] = await seed.db
      .select()
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, attempt.attemptId),
          eq(resultItems.registeredType, "repository_snapshot"),
        ),
      );
    if (!item) throw new Error("primary item missing");
    const publicationId = ulid();
    const providerPullRequestId = `provider-pr-${String(n)}`;
    const prNumber = 5100 + n;
    await seedCompletedResultPublication(seed.db, {
      id: publicationId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      primaryItemId: item.id,
      provider: "github",
      providerPullRequestId,
      providerPullRequestNumber: prNumber,
      providerPullRequestUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
      baseBranch: "main",
      headBranch: branch,
      submittedHeadSha: submittedHeadSha,
      createdAt: new Date("2026-09-06T05:00:00.000Z"),
    });
    const [project] = await seed.db
      .select()
      .from(projects)
      .where(eq(projects.id, seeded.projectId));
    if (!project) throw new Error("project missing");
    setSlackRoutingClientFactory(() => createFakeSlackClient());
    const [choice] = await prepareResultDocumentPublicationChoices(seed.db, "slack", {
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      authenticatedSurface: { kind: "web", actorUserId: seeded.userId },
      requestNonce: ulid(),
    });
    if (!choice) throw new Error("frozen merge publication missing");
    const input = {
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      resultPublicationId: publicationId,
      actorUserId: seeded.userId,
      commandId: `merge-publish-${String(n)}`,
      documentPublication: choice.documentPublication,
    };
    const merged: ProviderTerminalIngressInput = {
      projectId: seeded.projectId,
      provider: "github",
      deliveryId: `provider-status:poll:${publicationId}`,
      payloadHash: "a".repeat(64),
      eventKind: "pull_request_merged",
      eventPayload: {
        providerPullRequestId,
        number: prNumber,
        headBranch: branch,
        terminalHeadSha: submittedHeadSha,
        mergeCommitSha: "c".repeat(40),
        occurredAt: "2026-09-06T06:00:00.000Z",
      },
    };
    const ingress = await seedTerminalPollEvidence(
      seed.db,
      seeded,
      merged.eventPayload,
      publicationId,
    );
    return {
      ingress,
      seeded,
      slack,
      project,
      attempt,
      documentId: document.id,
      existingDocument,
      publicationId,
      input,
      merged,
    };
  }
  type Fixture = Awaited<ReturnType<typeof publishedResult>>;

  /** Reserve a `not_started` command and stop before the claim. */
  async function reserveOnly(f: Fixture) {
    await expect(
      acceptAndMergeResult(seed.db, f.input, {
        afterCommandReserved: () => Promise.reject(new Error(RESERVED)),
      }),
    ).rejects.toThrow(RESERVED);
    const [command] = await commandRow(f);
    expect(command).toMatchObject({
      state: "pending",
      provider_mutation_state: "not_started",
      document_publication: f.input.documentPublication,
      claim_token: null,
    });
    return command;
  }

  function removeMembership(f: Fixture) {
    return seed.db
      .delete(members)
      .where(
        and(eq(members.organizationId, f.seeded.accountId), eq(members.userId, f.seeded.userId)),
      );
  }

  function commandRow(f: Fixture) {
    return env.readCommitted<{
      id: string;
      state: string;
      provider_mutation_state: string;
      document_publication: ResultDocumentPublicationRef | null;
      claim_token: string | null;
      last_error_code: string | null;
    }>(
      `SELECT id, state, provider_mutation_state, document_publication, claim_token, last_error_code
         FROM result_member_merge_commands WHERE attempt_id = $1`,
      [f.attempt.attemptId],
    );
  }

  function providerReviews(f: Fixture) {
    return env.readCommitted<{
      decision: string;
      document_publication: ResultDocumentPublicationRef | null;
    }>(`SELECT decision, document_publication FROM result_reviews WHERE attempt_id = $1`, [
      f.attempt.attemptId,
    ]);
  }

  function documentApplications(f: Fixture) {
    return env.readCommitted<{ state: string }>(
      `SELECT state FROM task_effects
        WHERE effect_kind = 'result_document_apply' AND target = $1`,
      [f.attempt.attemptId],
    );
  }

  function attemptAndDocument(f: Fixture) {
    return env.readCommitted<{ attempt: string; placement: string; publish_requests: number }>(
      `SELECT a.state AS attempt, d.placement,
              (SELECT count(*)::int FROM canvas_sync_requests r
                WHERE r.document_id = d.id AND r.reason = 'publish') AS publish_requests
         FROM result_attempts a, documents d
        WHERE a.id = $1 AND d.id = $2`,
      [f.attempt.attemptId, f.documentId],
    );
  }

  function lockedRelations(pid: number) {
    return env.readCommitted<{ relation: string }>(
      `SELECT DISTINCT c.relname AS relation
         FROM pg_locks l
         JOIN pg_class c ON c.oid = l.relation
        WHERE l.pid = $1 AND l.granted AND l.mode = 'RowShareLock'
          AND c.relname IN ('tasks', 'result_member_merge_commands')
        ORDER BY c.relname`,
      [pid],
    );
  }

  it("takes a frozen provider input's authority before the task row on a fresh merge", async () => {
    const f = await publishedResult();
    const provider = await seedProviderProposal(seed.db, f.seeded, f.seeded, f.slack, 1);
    await seed.db.insert(resultItems).values({
      id: ulid(),
      projectId: f.seeded.projectId,
      attemptId: f.attempt.attemptId,
      position: 10,
      registeredType: "document_proposal",
      role: "supporting",
      title: provider.proposal.title,
      displayMetadata: { document: provider.resultRef },
      documentId: provider.document.id,
      documentProposalId: provider.proposal.id,
    });
    const input = { ...f.input, documentPublication: undefined };
    let holding = false;
    let running: Promise<unknown> | undefined;
    try {
      // Submission's order: the provider installation, then the task row.
      await holder.query("BEGIN");
      holding = true;
      await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
        f.slack.integration.id,
      ]);
      running = acceptAndMergeResult(first.db, input, {
        afterCommandReserved: () => Promise.reject(new Error(RESERVED)),
      });
      expect(await env.waitUntilBlocked(first, { operation: running })).toEqual([holder.pid]);
      expect(
        await nowaitProbe(second, "SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT", [
          f.seeded.taskId,
        ]),
      ).toBe("acquired");
      await holder.query("COMMIT");
      holding = false;
      const [settled] = await Promise.allSettled([running]);
      expectNoDeadlock(settled);
    } finally {
      if (holding) await holder.query("ROLLBACK");
      await Promise.allSettled(running ? [running] : []);
    }
  });

  it("refuses a stale publication base before reserving a member merge", async () => {
    const f = await publishedResult({ existingDocument: true });
    const document = f.existingDocument;
    if (!document) throw new Error("publication base missing");
    // Keep invalidation pending so admission itself must recheck the publication base.
    const withoutDrain = new Proxy(seed.db, {
      has(target, property) {
        return property !== "$client" && Reflect.has(target, property);
      },
    }) as AppDb;
    await saveDocumentAsHuman(
      withoutDrain,
      { projectId: f.seeded.projectId, userId: f.seeded.userId },
      {
        documentId: document.id,
        version: document.version,
        title: document.title,
        kind: document.kind,
        body: "Release notes changed by a human.",
        rationale: "Race the reserved publication choice.",
      },
    );
    await expect(acceptAndMergeResult(first.db, f.input)).rejects.toThrow(
      "Couldn't publish. Try again.",
    );
    expect(await commandRow(f)).toEqual([]);
    expect(await documentApplications(f)).toEqual([]);
    expect(pinnedProvider).not.toHaveBeenCalled();
    expect(
      await env.readCommitted(
        "SELECT consumed_at FROM slack_canvas_publish_requests WHERE id = $1",
        [f.input.documentPublication.requestId],
      ),
    ).toEqual([{ consumed_at: null }]);
  });

  it.each(["unchanged", "claim-replaced", "settled"] as const)(
    "rate-limit reset locks the task before the command and respects %s ownership",
    async (ownership) => {
      const f = await publishedResult();
      const command = await reserveOnly(f);
      if (!command) throw new Error("merge command missing");
      const [effectRow] = await env.readCommitted<{ id: string }>(
        "SELECT id FROM task_effects WHERE effect_kind = 'result_member_merge' AND target = $1",
        [command.id],
      );
      if (!effectRow) throw new Error("merge effect missing");
      const [effect] = await claimEffects(first.db, { effectIds: [effectRow.id], limit: 1 });
      if (!effect) throw new Error("merge effect not claimed");
      const put = barrier();
      const answer = barrier();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockResolvedValue({
          id: f.merged.eventPayload.providerPullRequestId,
          number: f.merged.eventPayload.number,
          state: "open",
          targetBranch: "main",
          webUrl: `https://github.com/o/r/pull/${String(f.merged.eventPayload.number)}`,
          sourceRepositoryId: "123",
          targetRepositoryId: "123",
          headBranch: f.merged.eventPayload.headBranch,
          headSha: f.merged.eventPayload.terminalHeadSha,
          mergeCommitSha: null,
          mergeable: true,
        }),
        mergePullRequest: vi.fn(async () => {
          put.release();
          await answer.wait;
          throw new GitProviderRateLimitedError("retry later", 403);
        }),
      } as never);
      const running = handleResultMemberMergeEffect(first.db, effect);
      let holding = false;
      try {
        await put.wait;
        await holder.query("BEGIN");
        holding = true;
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [
          f.seeded.taskId,
        ]);
        answer.release();
        expect(await env.waitUntilBlocked(first)).toEqual([holder.pid]);
        expect(await waitingStatement(first.pid)).toMatch(TASK_ROW_LOCK);
        expect(
          await nowaitProbe(
            second,
            "SELECT id FROM result_member_merge_commands WHERE id = $1 FOR UPDATE NOWAIT",
            [command.id],
          ),
        ).toBe("acquired");
        if (ownership === "claim-replaced") {
          await holder.query(
            "UPDATE result_member_merge_commands SET claim_token = 'replacement-claim' WHERE id = $1",
            [command.id],
          );
        } else if (ownership === "settled") {
          await holder.query(
            "UPDATE result_member_merge_commands SET state = 'reconciling', claim_token = NULL, claim_expires_at = NULL, provider_call_deadline_at = NULL, takeover_ready_at = NULL WHERE id = $1",
            [command.id],
          );
        }
        await holder.query("COMMIT");
        holding = false;
        await expect(running).resolves.toMatchObject({ outcome: "retryable" });
        expect(await commandRow(f)).toEqual([
          expect.objectContaining(
            ownership === "unchanged"
              ? {
                  state: "pending",
                  provider_mutation_state: "not_started",
                  claim_token: null,
                  last_error_code: "provider_rate_limited",
                }
              : ownership === "claim-replaced"
                ? {
                    state: "pending",
                    provider_mutation_state: "dispatched",
                    claim_token: "replacement-claim",
                    last_error_code: null,
                  }
                : {
                    state: "reconciling",
                    provider_mutation_state: "dispatched",
                    claim_token: null,
                    last_error_code: null,
                  },
          ),
        ]);
      } finally {
        answer.release();
        if (holding) await holder.query("ROLLBACK");
        await Promise.allSettled([running]);
      }
    },
    90_000,
  );

  /** The statement `pid` is waiting in, to name the row it queues on. */
  async function waitingStatement(pid: number) {
    const [row] = await env.readCommitted<{ query: string }>(
      "SELECT query FROM pg_stat_activity WHERE pid = $1",
      [pid],
    );
    return row?.query ?? "";
  }

  async function settleDocumentApplication(f: Fixture, db = seed.db) {
    const [application] = await env.readCommitted<{ id: string }>(
      `SELECT id FROM task_effects
        WHERE effect_kind = 'result_document_apply' AND target = $1 AND state = 'pending'`,
      [f.attempt.attemptId],
    );
    if (!application) throw new Error("document application effect missing");
    const [effect] = await claimEffects(db, {
      kinds: ["result_document_apply"],
      effectIds: [application.id],
      limit: 1,
    });
    if (!effect) throw new Error("document application effect missing");
    return handleResultDocumentApplyEffect(db, effect);
  }

  /** The application's owner died before it started, so recovery releases it. */
  async function releaseDocumentApplication(f: Fixture) {
    const [application] = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "result_document_apply"),
          eq(taskEffects.target, f.attempt.attemptId),
        ),
      );
    if (!application) throw new Error("document application effect missing");
    await seed.db.transaction((tx) =>
      recoverResultDocumentApplication(tx, application, new Date()),
    );
    expect(await documentApplications(f)).toEqual([{ state: "dead" }]);
  }

  it.each([
    "repository retired",
    "repository conflict",
    "repository locked",
    "lease expired",
    "removal recorded",
  ] as const)(
    "rechecks a recorded document repair at reopen: %s",
    async (change) => {
      const f = await publishedResult();
      const [publicationTask] = await seed.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, f.seeded.taskId));
      if (!publicationTask) throw new Error("Missing published Result task");
      await updateTaskPolicy(seed.db, publicationTask.id, {
        executionPolicy: { ...publicationTask.executionPolicy, retention: "standard" },
      });
      await f.ingress.ingest(seed.db, f.merged);
      const [effect] = await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.effectKind, "result_document_apply"),
            eq(taskEffects.target, f.attempt.attemptId),
          ),
        );
      const [proposal] = await seed.db
        .select()
        .from(documentProposals)
        .where(eq(documentProposals.documentId, f.documentId));
      const [coordinator] = await seed.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.seeded.coordinator.id));
      const [task] = await seed.db.select().from(tasks).where(eq(tasks.id, f.seeded.taskId));
      if (!effect || !proposal || !coordinator?.runtimeId || !task?.remoteId)
        throw new Error("Missing repair fixture");
      expect(effect.resultDocumentExecutionState).toBe("not_started");
      const runtimeId = coordinator.runtimeId;
      const mergeCommitSha = f.merged.eventPayload.mergeCommitSha;
      if (!mergeCommitSha) throw new Error("Missing repair merge SHA");
      await seed.db.transaction(async (tx) => {
        await lockDocumentApplicationTask(tx, task.id);
        const repair = await recordResultDocumentRepairOpened(tx, {
          taskId: task.id,
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          proposalRef: "document proposal",
          reason: "Document base changed",
          repairKind: "post_merge",
          mergeCommitSha,
          confirmedProposalIds: [],
          unresolvedProposalIds: [proposal.id],
        });
        expect(repair.payload.applicationEffectId).toBe(effect.id);
        expect(
          await releaseUnstartedResultDocumentApplication(
            tx,
            effect,
            "document_application_owner_dead",
          ),
        ).toBe(false);
      });
      const executionRepo = {
        kind: "git",
        projectId: f.seeded.projectId,
        repoUrl: "https://github.com/o/r",
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: false,
      } as const;
      await confirmTestAgentDataRemoval(seed.db, runtimeId, coordinator.id);
      await seed.db
        .update(agents)
        .set({
          state: "unknown",
          pid: null,
          worktreePath: "",
          runtimeId: change === "removal recorded" ? runtimeId : null,
          turnIncarnationId: null,
          executionRepo,
        })
        .where(eq(agents.id, coordinator.id));
      await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, task.id));
      await connectTestRuntime(seed.db, runtimeId);
      await seed.db
        .update(runtimes)
        .set({
          availableAdapters: [
            {
              id: "claude",
              name: "Claude",
              models: [{ id: "opus" }, { id: "sonnet" }],
            },
          ],
        })
        .where(eq(runtimes.id, runtimeId));
      if (change === "removal recorded")
        await seed.query(
          `UPDATE task_effects SET retry_attempts = 1, retry_last_error = 'lease_expired',
            retry_first_failed_at = now() - interval '1 hour', retry_not_before = now()
           WHERE id = $1`,
          [effect.id],
        );
      const [leased] = await claimEffects(first.db, { effectIds: [effect.id], limit: 1 });
      if (!leased) throw new Error("Repair lease missing");

      const transient = change === "repository locked";
      const reachedBackoff = barrier();
      const resumeRetry = barrier();
      using retryClock = transient
        ? vi.spyOn(contentionRetryClock, "now").mockReturnValue(0)
        : undefined;
      using backoff = transient
        ? vi.spyOn(contentionRetryClock, "sleep").mockImplementationOnce(() => {
            reachedBackoff.release();
            return resumeRetry.wait;
          })
        : undefined;
      await holder.query("BEGIN");
      let holding = true;
      let applying: ReturnType<typeof handleResultDocumentApplyEffect> | undefined;
      try {
        if (transient) {
          await holder.query("SELECT id FROM project_git_remotes WHERE id = $1 FOR UPDATE", [
            task.remoteId,
          ]);
          applying = handleResultDocumentApplyEffect(first.db, leased);
          await Promise.race([
            reachedBackoff.wait,
            applying.then((result) => {
              throw new Error(`Repair did not retry: ${JSON.stringify(result)}`);
            }),
          ]);
          expect(retryClock).toHaveBeenCalled();
          expect(backoff).toHaveBeenCalledOnce();
          expect(
            await env.readCommitted("SELECT state, last_error FROM task_effects WHERE id = $1", [
              effect.id,
            ]),
          ).toEqual([{ state: "leased", last_error: null }]);
        } else {
          await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE", [
            runtimeId,
          ]);
          applying = handleResultDocumentApplyEffect(first.db, leased);
          void applying.catch(() => undefined);
          expect(await env.waitUntilBlocked(first, { operation: applying })).toEqual([holder.pid]);
          expect(await waitingStatement(first.pid)).toMatch(/from "runtimes".*for no key update/i);
          if (change === "repository retired") {
            await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [
              task.projectId,
            ]);
            await holder.query(
              "UPDATE project_git_remotes SET state = 'retired', is_default = false WHERE id = $1",
              [task.remoteId],
            );
          } else if (change === "repository conflict") {
            await holder.query(
              "UPDATE project_git_remotes SET repository_conflict_revision = gen_random_uuid() WHERE id = $1",
              [task.remoteId],
            );
          } else if (change === "removal recorded") {
            await second.db.transaction(async (tx) => {
              await lockDocumentApplicationTask(tx, task.id);
              await tx
                .select({ id: agents.id })
                .from(agents)
                .where(eq(agents.id, coordinator.id))
                .for("update");
              await requestAgentDataRemoval(tx, [
                { agentId: coordinator.id, runtimeId, scope: "checkout" },
              ]);
            });
          } else {
            await holder.query(
              "UPDATE task_effects SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
              [effect.id],
            );
          }
        }
        await holder.query("COMMIT");
        holding = false;
        resumeRetry.release();
        await expect(applying).resolves.toEqual({
          outcome: transient
            ? "settled"
            : change === "lease expired"
              ? "lost_lease"
              : "retry_scheduled",
        });
      } finally {
        if (holding) await holder.query("ROLLBACK");
        resumeRetry.release();
        await Promise.allSettled(applying ? [applying] : []);
      }

      expect(
        await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
          task.id,
        ]),
      ).toEqual([transient ? { phase: "execute", cycle: 2 } : { phase: "closed", cycle: 1 }]);
      expect(
        await env.readCommitted("SELECT execution_repo FROM agents WHERE id = $1", [
          coordinator.id,
        ]),
      ).toEqual([
        {
          execution_repo: transient
            ? {
                ...executionRepo,
                effectiveRepoUrl: executionRepo.repoUrl,
                verifiedOwner: {
                  provider: "github",
                  forgeOrigin: "https://github.com",
                  repositoryId: "123",
                },
              }
            : executionRepo,
        },
      ]);
      const [application] = await env.readCommitted<{ state: string; last_error: string | null }>(
        "SELECT state, last_error FROM task_effects WHERE id = $1",
        [effect.id],
      );
      if (change === "repository retired" || change === "repository conflict") {
        expect(application?.state).toBe("pending");
        expect(application?.last_error).toContain(
          change === "repository retired"
            ? "recorded repository is not attached"
            : "recorded repository identity cannot be verified",
        );
      } else if (change === "removal recorded") {
        expect(application?.state).toBe("pending");
        expect(application?.last_error).toContain("waits for agent data removal");
        const [clock] = await env.readCommitted<{ later: Date }>(
          "SELECT date_trunc('milliseconds', clock_timestamp()) + interval '25 hours' AS later",
        );
        if (!clock) throw new Error("Missing database clock");
        const [stillWaiting] = await claimEffects(first.db, {
          effectIds: [effect.id],
          limit: 1,
          now: clock.later,
        });
        if (!stillWaiting) throw new Error("Document repair must survive the old retry deadline");
        expect(stillWaiting).toMatchObject({
          retryAttempts: 0,
          retryFirstFailedAt: null,
          retryNotBefore: null,
          retryLastError: null,
        });
        await expect(handleResultDocumentApplyEffect(first.db, stillWaiting)).resolves.toEqual({
          outcome: "retry_scheduled",
        });
        const removal = await removalPending(seed.db, runtimeId, coordinator.id);
        if (!removal) throw new Error("recorded removal missing");
        await settleAgentDataRemoval(second.db, removal, { done: true });
        const [repair] = await claimEffects(first.db, {
          kinds: ["result_document_apply"],
          limit: 1,
        });
        if (!repair || repair.id !== effect.id) throw new Error("document repair was not woken");
        await expect(handleResultDocumentApplyEffect(first.db, repair)).resolves.toEqual({
          outcome: "settled",
        });
        expect(
          await env.readCommitted("SELECT phase, cycle FROM task_states WHERE task_id = $1", [
            task.id,
          ]),
        ).toEqual([{ phase: "execute", cycle: 2 }]);
      } else {
        expect(application).toEqual({
          state: transient ? "succeeded" : "leased",
          last_error: null,
        });
      }
      expect(pinnedProvider).not.toHaveBeenCalled();
    },
    90_000,
  );

  /** Park any transaction that writes `table` for `column = value` on `key`. */
  async function installGate(
    table: string,
    event: "INSERT" | "UPDATE",
    condition: string,
  ): Promise<{ key: string; drop: () => Promise<void> }> {
    const suffix = ulid().toLowerCase();
    const fn = `member_merge_gate_${suffix}`;
    const trigger = `member_merge_trigger_${suffix}`;
    const key = `member-merge-gate-${suffix}`;
    await seed.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${condition} THEN
          PERFORM pg_advisory_xact_lock(hashtext('${key}'));
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${trigger} BEFORE ${event} ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${fn}();
    `);
    return {
      key,
      drop: async () => {
        await seed.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
        await seed.query(`DROP FUNCTION IF EXISTS ${fn}()`);
      },
    };
  }

  /**
   * 937/2. The command is reserved, then the actor loses membership. A retry
   * of the same command enters `claimCommand`, finds no authority and
   * abandons. The provider handoff for the webhook merge races it.
   *
   * abandon-first parks the claim transaction at its abandon UPDATE, holding
   * the task row and the command. The webhook's terminal transaction waits on
   * the task row. The handoff then reads an abandoned command, so the review
   * carries no publish and the document application has no member merge.
   *
   * handoff-first parks `finalizeMatched` at its review insert, after it
   * holds the task row and the command. The retry waits on the task row. The
   * review carries publish and moves the command to `reconciling`, so the
   * retry waits for the document application that commits the command,
   * without a provider read.
   */
  it.each(["abandon-first", "handoff-first"] as const)(
    "keeps the publish choice and the member merge command consistent when %s",
    async (order) => {
      const f = await publishedResult();
      const command = await reserveOnly(f);
      if (!command) throw new Error("command missing");
      const getPullRequestStatus = vi.fn().mockRejectedValue(new Error("status unavailable"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest: vi.fn(),
      } as never);

      const gate =
        order === "abandon-first"
          ? await installGate(
              "result_member_merge_commands",
              "UPDATE",
              `OLD.id = '${command.id}' AND NEW.state = 'abandoned'`,
            )
          : await installGate(
              "result_reviews",
              "INSERT",
              `NEW.attempt_id = '${f.attempt.attemptId}'`,
            );
      let holderOpen = false;
      let retrying: Promise<unknown> | undefined;
      let handing: Promise<unknown> | undefined;
      const retry = () =>
        acceptAndMergeResult(second.db, f.input, {
          afterCommandReserved: async () => {
            await removeMembership(f);
          },
        });
      try {
        await holder.query("BEGIN");
        holderOpen = true;
        await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [gate.key]);
        if (order === "abandon-first") {
          retrying = retry();
          expect(await env.waitUntilBlocked(second)).toEqual([holder.pid]);
          expect(await lockedRelations(second.pid)).toEqual([
            { relation: "result_member_merge_commands" },
            { relation: "tasks" },
          ]);
          handing = f.ingress.ingest(first.db, f.merged);
          expect(await env.waitUntilBlocked(first)).toEqual([second.pid]);
        } else {
          handing = f.ingress.ingest(first.db, f.merged);
          expect(await env.waitUntilBlocked(first)).toEqual([holder.pid]);
          expect(await lockedRelations(first.pid)).toEqual([
            { relation: "result_member_merge_commands" },
            { relation: "tasks" },
          ]);
          retrying = retry();
          expect(await env.waitUntilBlocked(second)).toEqual([first.pid]);
          expect(await waitingStatement(second.pid)).toMatch(TASK_ROW_LOCK);
        }
        await holder.query("COMMIT");
        holderOpen = false;
        const [retried, handed] = await Promise.allSettled([retrying, handing]);
        expectNoDeadlock(retried);
        expectNoDeadlock(handed);
        fulfilled(handed);
        if (order === "abandon-first") {
          expect(rejection(retried)).toBe(RESULT_MERGE_AUTHORITY_LOST_MESSAGE);
        } else {
          fulfilled(retried);
          expect(retried.status === "fulfilled" && retried.value).toBeNull();
        }
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await gate.drop();
        await Promise.allSettled([retrying, handing]);
      }
      if (order === "abandon-first") {
        expect(getPullRequestStatus).not.toHaveBeenCalled();
        expect(await commandRow(f)).toEqual([
          expect.objectContaining({ state: "abandoned", last_error_code: "authority_lost" }),
        ]);
        expect(await providerReviews(f)).toEqual([
          { decision: "provider_merge", document_publication: null },
        ]);
        expect(await documentApplications(f)).toEqual([{ state: "pending" }]);
        await expect(settleDocumentApplication(f)).resolves.toEqual({ outcome: "settled" });
        expect(await attemptAndDocument(f)).toEqual([
          { attempt: "accepted", placement: "library", publish_requests: 0 },
        ]);
        expect(await commandRow(f)).toEqual([expect.objectContaining({ state: "abandoned" })]);
      } else {
        expect(await providerReviews(f)).toEqual([
          { decision: "provider_merge", document_publication: f.input.documentPublication },
        ]);
        expect(await documentApplications(f)).toEqual([{ state: "pending" }]);
        // The review promised publish on behalf of the command, so the command
        // stays open for the document application to commit it.
        expect(getPullRequestStatus).not.toHaveBeenCalled();
        expect(await commandRow(f)).toEqual([
          expect.objectContaining({
            state: "reconciling",
            provider_mutation_state: "not_started",
          }),
        ]);
        await expect(settleDocumentApplication(f)).resolves.toEqual({ outcome: "settled" });
        expect(await attemptAndDocument(f)).toEqual([
          { attempt: "accepted", placement: "library", publish_requests: 1 },
        ]);
        expect(await commandRow(f)).toEqual([expect.objectContaining({ state: "committed" })]);
      }
      expect(await documentApplications(f)).toEqual([{ state: "succeeded" }]);
    },
    90_000,
  );

  /**
   * Reserve and claim both lock the task row first. reserve-first parks a
   * reservation inside its multi-table lock, after the task row, and a claim
   * of the same command waits on the task row. claim-first parks the claim
   * after the task row and the command, and a reservation waits on the task
   * row. The status read fails, so every claimant releases its claim.
   */
  it.each(["reserve-first", "claim-first"] as const)(
    "serializes reserve and claim of one member merge command on the task row, %s",
    async (order) => {
      const f = await publishedResult();
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus: vi.fn().mockRejectedValue(new Error("status unavailable")),
        mergePullRequest: vi.fn(),
      } as never);
      const held = { open: false };
      const lockPublication = async () => {
        await holder.query("BEGIN");
        held.open = true;
        await holder.query("SELECT id FROM result_attempt_publications WHERE id = $1 FOR UPDATE", [
          f.publicationId,
        ]);
      };
      let reserving: Promise<unknown> | undefined;
      let claiming: Promise<unknown> | undefined;
      try {
        if (order === "reserve-first") {
          const claimMay = barrier();
          const reserved = barrier();
          claiming = acceptAndMergeResult(second.db, f.input, {
            afterCommandReserved: async () => {
              reserved.release();
              await claimMay.wait;
            },
          });
          await reserved.wait;
          await lockPublication();
          reserving = acceptAndMergeResult(first.db, f.input);
          expect(await env.waitUntilBlocked(first)).toEqual([holder.pid]);
          expect(await lockedRelations(first.pid)).toContainEqual({ relation: "tasks" });
          claimMay.release();
          expect(await env.waitUntilBlocked(second)).toEqual([first.pid]);
          expect(await waitingStatement(second.pid)).toMatch(TASK_ROW_LOCK);
        } else {
          await reserveOnly(f);
          claiming = acceptAndMergeResult(second.db, f.input, {
            afterCommandReserved: lockPublication,
          });
          expect(await env.waitUntilBlocked(second)).toEqual([holder.pid]);
          expect(await lockedRelations(second.pid)).toEqual([
            { relation: "result_member_merge_commands" },
            { relation: "tasks" },
          ]);
          reserving = acceptAndMergeResult(first.db, f.input);
          expect(await env.waitUntilBlocked(first)).toEqual([second.pid]);
          expect(await waitingStatement(first.pid)).toMatch(TASK_ROW_LOCK);
        }
        await holder.query("COMMIT");
        held.open = false;
        const settled = await Promise.allSettled([reserving, claiming]);
        settled.forEach(expectNoDeadlock);
        for (const result of settled) {
          const message = rejection(result);
          if (message !== RESULT_MERGE_IN_PROGRESS_MESSAGE)
            expect(message).toMatch(PROVIDER_STATUS_REFUSAL);
        }
      } finally {
        if (held.open) await holder.query("ROLLBACK");
        await Promise.allSettled([reserving, claiming]);
      }
      expect(await commandRow(f)).toEqual([
        expect.objectContaining({
          state: "pending",
          provider_mutation_state: "not_started",
          claim_token: null,
          last_error_code: PROVIDER_STATUS_UNAVAILABLE,
        }),
      ]);
    },
    90_000,
  );
  it("reports an unclaimed merge effect before waiting for the command lock", async () => {
    const f = await publishedResult();
    const command = await reserveOnly(f);
    if (!command) throw new Error("command missing");
    const [row] = await env.readCommitted<{ id: string }>(
      "SELECT id FROM task_effects WHERE effect_kind = 'result_member_merge' AND target = $1",
      [command.id],
    );
    if (!row) throw new Error("merge effect missing");
    const [leased] = await claimEffects(first.db, { effectIds: [row.id], limit: 1 });
    if (!leased) throw new Error("merge effect not leased");
    expect(leased).toMatchObject({ id: row.id, state: "leased", attempts: 1 });

    const afterEffectLeased = vi.fn();
    const retrying = acceptAndMergeResult(second.db, f.input, { afterEffectLeased });
    const observed = Promise.allSettled([retrying]);
    try {
      await expect(env.waitUntilBlocked(second, { operation: retrying })).rejects.toMatchObject({
        message: RESULT_MERGE_IN_PROGRESS_MESSAGE,
        cause: {
          effectId: row.id,
          effect: {
            id: row.id,
            state: "leased",
            availableAt: leased.availableAt,
            retryNotBefore: null,
            retryGaveUpAt: null,
            attempts: 1,
            leaseExpiresAt: leased.leaseExpiresAt,
            due: true,
          },
        },
      });
      expect(afterEffectLeased).not.toHaveBeenCalled();
      expect(pinnedProvider).not.toHaveBeenCalled();
    } finally {
      await observed;
    }
  }, 30_000);

  it("reconciles a verified merged poll before any PUT through a read-only effect lease", async () => {
    const f = await publishedResult();
    await reserveOnly(f);
    await f.ingress.ingest(seed.db, f.merged);
    const waitingProvider = vi.fn();
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus: waitingProvider,
      mergePullRequest: waitingProvider,
    } as never);
    // The handoff's document application commits the command; the merge waits for it.
    await expect(acceptAndMergeResult(second.db, f.input)).resolves.toBeNull();
    expect(pinnedProvider).not.toHaveBeenCalled();
    expect(waitingProvider).not.toHaveBeenCalled();
    await releaseDocumentApplication(f);
    const getPullRequestStatus = vi.fn().mockResolvedValue({
      id: f.merged.eventPayload.providerPullRequestId,
      number: f.merged.eventPayload.number,
      state: "merged",
      webUrl: `https://github.com/o/r/pull/${String(f.merged.eventPayload.number)}`,
      sourceRepositoryId: "123",
      targetRepositoryId: "123",
      targetBranch: "main",
      headBranch: f.merged.eventPayload.headBranch,
      headSha: f.merged.eventPayload.terminalHeadSha,
      mergeCommitSha: f.merged.eventPayload.mergeCommitSha,
      mergedAt: f.merged.eventPayload.occurredAt,
      mergeable: true,
    });
    const mergePullRequest = vi.fn();
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus,
      mergePullRequest,
    } as never);
    // Once the application released, the merge reconciles read-only and arms
    // the next generation from the committed review.
    await expect(acceptAndMergeResult(second.db, f.input)).resolves.toBeNull();
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(mergePullRequest).not.toHaveBeenCalled();
    const producer = vi.mocked(pinnedProvider).mock.lastCall?.[2].owner.producer;
    expect(producer?.kind).toBe("member");
    expect(typeof producer?.effect?.id).toBe("string");
    expect(typeof producer?.effect?.leaseToken).toBe("string");
    await expect(settleDocumentApplication(f)).resolves.toEqual({ outcome: "settled" });
    expect(await commandRow(f)).toEqual([
      expect.objectContaining({ state: "committed", provider_mutation_state: "not_started" }),
    ]);
    expect(mergePullRequest).not.toHaveBeenCalled();
  }, 30_000);

  function mergedStatusOf(f: Fixture) {
    return {
      id: f.merged.eventPayload.providerPullRequestId,
      number: f.merged.eventPayload.number,
      state: "merged",
      targetBranch: "main",
      webUrl: `https://github.com/o/r/pull/${String(f.merged.eventPayload.number)}`,
      sourceRepositoryId: "123",
      targetRepositoryId: "123",
      headBranch: f.merged.eventPayload.headBranch,
      headSha: f.merged.eventPayload.terminalHeadSha,
      mergeCommitSha: f.merged.eventPayload.mergeCommitSha,
      mergedAt: f.merged.eventPayload.occurredAt,
      mergeable: true,
    };
  }

  it("settles a merge while other work of the account keeps its shared lock", async () => {
    const f = await publishedResult();
    const mergedStatus = mergedStatusOf(f);
    const mergePullRequest = vi.fn().mockResolvedValue(mergedStatus);
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus: vi
        .fn()
        .mockResolvedValue({ ...mergedStatus, state: "open", mergeCommitSha: null }),
      mergePullRequest,
    } as never);
    const other = holdLocks(holder, (tx) => lockProjectCoverage(tx, f.seeded.accountId, []));
    try {
      await other.ready;
      await acceptAndMergeResult(first.db, f.input);
      await settleDocumentApplication(f);
      expect(await commandRow(f)).toEqual([expect.objectContaining({ state: "committed" })]);
      expect(mergePullRequest).toHaveBeenCalledOnce();
    } finally {
      await other.end();
    }
  }, 30_000);

  it("a concurrent original-dispatch retry cannot send a second merge PUT", async () => {
    const f = await publishedResult();
    const claimed = barrier(),
      release = barrier();
    const mergedStatus = mergedStatusOf(f);
    const getPullRequestStatus = vi
      .fn()
      .mockResolvedValue({ ...mergedStatus, state: "open", mergeCommitSha: null });
    const mergePullRequest = vi.fn().mockResolvedValue(mergedStatus);
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus,
      mergePullRequest,
    } as never);
    const firstAttempt = acceptAndMergeResult(first.db, f.input, {
      afterCommandClaimed: async () => {
        claimed.release();
        await release.wait;
      },
    });
    const observed = Promise.allSettled([firstAttempt]);
    try {
      await Promise.race([
        claimed.wait,
        firstAttempt.then(() => {
          throw new Error("Merge settled before entering its claimed command");
        }),
      ]);
      await expect(acceptAndMergeResult(second.db, f.input)).rejects.toThrow(
        RESULT_MERGE_IN_PROGRESS_MESSAGE,
      );
      expect(mergePullRequest).not.toHaveBeenCalled();
    } finally {
      release.release();
    }
    const [outcome] = await observed;
    if (outcome.status === "rejected")
      expect(String(outcome.reason)).toContain("provider_merge_unresolved");
    await settleDocumentApplication(f);
    expect(await commandRow(f)).toEqual([expect.objectContaining({ state: "committed" })]);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  }, 30_000);

  it("refuses a reconciliation status read cleanly when project deletion wins after effect admission", async () => {
    const f = await publishedResult();
    const command = await reserveOnly(f);
    if (!command) throw new Error("Missing member merge command");
    await f.ingress.ingest(seed.db, f.merged);
    // No document application holds the attempt, so the merge reconciles itself.
    await releaseDocumentApplication(f);
    const getPullRequestStatus = vi.fn();
    const mergePullRequest = vi.fn();
    vi.mocked(pinnedProvider).mockReturnValue({
      getPullRequestStatus,
      mergePullRequest,
    } as never);
    const [row] = await env.readCommitted<{ id: string }>(
      "SELECT id FROM task_effects WHERE effect_kind = 'result_member_merge' AND target = $1",
      [command.id],
    );
    if (!row) throw new Error("Missing member merge effect");
    const [leased] = await claimEffects(second.db, { effectIds: [row.id], limit: 1 });
    if (!leased) throw new Error("Missing admitted member merge effect");
    await seed.query(
      "UPDATE projects SET canvas_deletion_started_at = clock_timestamp() WHERE id = $1",
      [f.seeded.projectId],
    );
    const refusing = handleResultMemberMergeEffect(second.db, leased);
    await expect(refusing).rejects.toBeInstanceOf(ExternalAdmissionSupersededError);
    await expect(refusing).rejects.toMatchObject({ reason: "key" });
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(await commandRow(f)).toEqual([
      expect.objectContaining({ provider_mutation_state: "not_started" }),
    ]);
  }, 30_000);

  /**
   * 944/1. The webhook handoff moved a publish command to `reconciling` and
   * armed its document application. The application settles while a retry of
   * the same command reserves or claims it. Every one of them locks the task
   * row before the command, so they serialize there.
   *
   * contender-first parks the reservation on the publication (held by
   * `holder`) or the claim on the command (held by `holder`), after each took
   * the task row. The application waits on the task row. A claim then waits
   * for the application without a status read, and the application commits
   * the command and completes the waiting merge effect.
   *
   * application-first parks the application's finalize transaction at its
   * attempt acceptance, after it holds the task row and the command and has
   * moved the documents. The reservation, or the command claim of an already
   * leased retry effect, waits on the task row and then replays the committed
   * command. The effect lease gate establishes eligibility before the race.
   */
  it.each([
    ["reserve", "contender-first"],
    ["reserve", "application-first"],
    ["claim", "contender-first"],
    ["claim", "application-first"],
  ] as const)(
    "settles the document application against a %s of the same command, %s",
    async (contender, order) => {
      const f = await publishedResult();
      const command = await reserveOnly(f);
      if (!command) throw new Error("command missing");
      await f.ingress.ingest(seed.db, f.merged);
      expect(await commandRow(f)).toEqual([expect.objectContaining({ state: "reconciling" })]);
      expect(await documentApplications(f)).toEqual([{ state: "pending" }]);
      const getPullRequestStatus = vi.fn().mockRejectedValue(new Error("status unavailable"));
      vi.mocked(pinnedProvider).mockReturnValue({
        getPullRequestStatus,
        mergePullRequest: vi.fn(),
      } as never);

      const held = { open: false };
      const applicationFinished = barrier();
      const claimMay = barrier();
      const hold = async (sql: string, params: string[]) => {
        await holder.query("BEGIN");
        held.open = true;
        await holder.query(sql, params);
      };
      const gate =
        order === "application-first"
          ? await installGate(
              "result_attempts",
              "UPDATE",
              `OLD.id = '${f.attempt.attemptId}' AND NEW.state = 'accepted'`,
            )
          : null;
      const observed: Promise<PromiseSettledResult<unknown>[]>[] = [];
      const observe = (operation: Promise<unknown>) => {
        observed.push(Promise.allSettled([operation]));
        return operation;
      };
      let retrying: Promise<unknown> | undefined;
      let applying: Promise<unknown> | undefined;
      try {
        if (order === "contender-first") {
          if (contender === "reserve") {
            await hold("SELECT id FROM result_attempt_publications WHERE id = $1 FOR UPDATE", [
              f.publicationId,
            ]);
            retrying = observe(
              acceptAndMergeResult(second.db, f.input, {
                afterCommandReserved: async () => {
                  await applicationFinished.wait;
                },
              }),
            );
          } else {
            retrying = observe(
              acceptAndMergeResult(second.db, f.input, {
                afterCommandReserved: () =>
                  hold("SELECT id FROM result_member_merge_commands WHERE id = $1 FOR UPDATE", [
                    command.id,
                  ]),
              }),
            );
          }
          expect(await env.waitUntilBlocked(second, { operation: retrying })).toEqual([holder.pid]);
          expect(await lockedRelations(second.pid)).toContainEqual({ relation: "tasks" });
          applying = observe(
            settleDocumentApplication(f, first.db).finally(() => {
              applicationFinished.release();
            }),
          );
          expect(await env.waitUntilBlocked(first, { operation: applying })).toEqual([second.pid]);
          expect(await waitingStatement(first.pid)).toMatch(APPLICATION_TASK_ROW_LOCK);
        } else {
          if (!gate) throw new Error("gate missing");
          await hold("SELECT pg_advisory_xact_lock(hashtext($1))", [gate.key]);
          const leased = barrier();
          if (contender === "claim") {
            retrying = observe(
              acceptAndMergeResult(second.db, f.input, {
                afterEffectLeased: async () => {
                  leased.release();
                  await claimMay.wait;
                },
              }),
            );
            await Promise.race([
              leased.wait,
              retrying.then(() => {
                throw new Error("member merge retry completed before the effect lease gate");
              }),
            ]);
          }
          applying = observe(settleDocumentApplication(f, first.db));
          expect(await env.waitUntilBlocked(first, { operation: applying })).toEqual([holder.pid]);
          expect(await lockedRelations(first.pid)).toEqual([
            { relation: "result_member_merge_commands" },
            { relation: "tasks" },
          ]);
          if (contender === "claim") claimMay.release();
          else retrying = observe(acceptAndMergeResult(second.db, f.input));
          expect(await env.waitUntilBlocked(second, { operation: retrying })).toEqual([first.pid]);
          expect(await waitingStatement(second.pid)).toMatch(TASK_ROW_LOCK);
        }
        await holder.query("COMMIT");
        held.open = false;
        const [retried, applied] = await Promise.allSettled([retrying, applying]);
        expectNoDeadlock(retried);
        expectNoDeadlock(applied);
        fulfilled(applied);
        if (applied.status === "fulfilled") {
          expect(applied.value).toEqual({ outcome: "settled" });
        }
        // The application can settle between reservation commit and effect dispatch.
        if (order === "contender-first" && contender === "claim") {
          fulfilled(retried);
          expect(retried.status === "fulfilled" && retried.value).toBeNull();
          expect(getPullRequestStatus).not.toHaveBeenCalled();
        } else {
          fulfilled(retried);
          expect(retried.status === "fulfilled" && retried.value).toMatchObject({
            decision: "accept",
            replayed: true,
          });
          expect(getPullRequestStatus).not.toHaveBeenCalled();
        }
      } finally {
        applicationFinished.release();
        claimMay.release();
        if (held.open) await holder.query("ROLLBACK");
        await Promise.all(observed);
        await gate?.drop();
      }
      expect(await attemptAndDocument(f)).toEqual([
        { attempt: "accepted", placement: "library", publish_requests: 1 },
      ]);
      expect(await commandRow(f)).toEqual([
        expect.objectContaining({
          state: "committed",
          document_publication: f.input.documentPublication,
          claim_token: null,
        }),
      ]);
      expect(await documentApplications(f)).toEqual([{ state: "succeeded" }]);
    },
    90_000,
  );

  /**
   * The member merge owner lock and the proposal conflict recorder read the
   * project row without locking it. Card counter writers take KEY SHARE on the
   * project while they hold the counter, so a project FOR UPDATE here closes a
   * cycle with them.
   */
  it("member merge reservation leaves the project to FK checks", async () => {
    const f = await publishedResult();
    const gate = await installGate(
      "result_member_merge_commands",
      "INSERT",
      `NEW.attempt_id = '${f.attempt.attemptId}'`,
    );
    let holderOpen = false;
    let reserving: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      holderOpen = true;
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [gate.key]);
      reserving = acceptAndMergeResult(first.db, f.input, {
        afterCommandReserved: () => Promise.reject(new Error(RESERVED)),
      });
      expect(await env.waitUntilBlocked(first)).toEqual([holder.pid]);
      expect(
        await nowaitProbe(second, `SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [
          f.seeded.projectId,
        ]),
      ).toBe("acquired");
      expect(
        await nowaitProbe(
          second,
          `SELECT 1 FROM result_attempt_publications WHERE id = $1 FOR SHARE NOWAIT`,
          [f.publicationId],
        ),
      ).toBe("locked");
      await holder.query("COMMIT");
      holderOpen = false;
      await expect(reserving).rejects.toThrow(RESERVED);
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await gate.drop();
      await Promise.allSettled([reserving]);
    }
  }, 90_000);

  it("proposal conflict recording leaves the project to FK checks", async () => {
    const f = await publishedResult();
    const [proposal] = await env.readCommitted<{ id: string }>(
      `SELECT id FROM document_proposals WHERE document_id = $1`,
      [f.documentId],
    );
    if (!proposal) throw new Error("proposal fixture missing");
    const gate = await installGate(
      "document_proposals",
      "UPDATE",
      `NEW.id = '${proposal.id}' AND NEW.state = 'conflicted'`,
    );
    let holderOpen = false;
    let recording: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      holderOpen = true;
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [gate.key]);
      recording = recordResultDocumentProposalConflict(
        first.db,
        new ResultDocumentProposalConflictError({
          taskId: f.seeded.taskId,
          resultId: f.attempt.resultId,
          attemptId: f.attempt.attemptId,
          proposalId: proposal.id,
          proposalRef: "unc://proposal/conflict-lock-mode",
          documentRef: "unc://document/conflict-lock-mode",
          documentId: f.documentId,
          expectedBaseRevisionId: "stale-base-revision",
        }),
      );
      expect(await env.waitUntilBlocked(first)).toEqual([holder.pid]);
      expect(
        await nowaitProbe(second, `SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [
          f.seeded.projectId,
        ]),
      ).toBe("acquired");
      expect(
        await nowaitProbe(second, `SELECT 1 FROM documents WHERE id = $1 FOR SHARE NOWAIT`, [
          f.documentId,
        ]),
      ).toBe("locked");
      await holder.query("COMMIT");
      holderOpen = false;
      await recording;
    } finally {
      if (holderOpen) await holder.query("ROLLBACK");
      await gate.drop();
      await Promise.allSettled([recording]);
    }
    const [row] = await env.readCommitted<{ state: string }>(
      `SELECT state FROM document_proposals WHERE id = $1`,
      [proposal.id],
    );
    expect(row?.state).toBe("conflicted");
  }, 90_000);

  it.each(["unchanged", "revised-head"] as const)(
    "analyzes memory before claiming the provider merge deadline and CAS-fences a %s conflict",
    async (change) => {
      const f = await publishedResult(),
        kindId = ulid();
      await seed.db.insert(memoryKinds).values({
        id: kindId,
        projectId: f.seeded.projectId,
        name: "entity",
        description: "Entities",
      });
      const fixture = { scaffold: f.seeded, kindId, kindName: "entity" };
      const base = await seedSharedMemory(seed, fixture, 1, "Base knowledge");
      const [head] = await seedMemoryHeads(seed, fixture, [
        { seq: 1, base, content: "Task knowledge" },
      ]);
      if (!head) throw new Error("Missing staged memory");
      await seed.query("UPDATE memories SET content='Human knowledge',version=2 WHERE id=$1", [
        base.id,
      ]);
      const command = await reserveOnly(f);
      if (!command) throw new Error("Missing reserved merge");
      const [row] = await env.readCommitted<{ id: string }>(
        "SELECT id FROM task_effects WHERE effect_kind='result_member_merge' AND target=$1",
        [command.id],
      );
      if (!row) throw new Error("Missing effect");
      const [effect] = await claimEffects(first.db, { effectIds: [row.id], limit: 1 });
      if (!effect) throw new Error("Missing merge lease");
      const entered = barrier(),
        release = barrier();
      stageApplyHooks.afterPhaseA = async (analysis) => {
        expect(analysis.conflicts).toHaveLength(1);
        entered.release();
        await release.wait;
      };
      const running = handleResultMemberMergeEffect(first.db, effect),
        watched = Promise.allSettled([running]);
      try {
        await entered.wait;
        expect(await first.query("SELECT 1 AS free")).toEqual([{ free: 1 }]);
        expect((await commandRow(f))[0]).toMatchObject({
          state: "pending",
          provider_mutation_state: "not_started",
          claim_token: null,
        });
        expect(
          await env.readCommitted(
            "SELECT provider_call_deadline_at FROM result_member_merge_commands WHERE id=$1",
            [command.id],
          ),
        ).toEqual([{ provider_call_deadline_at: null }]);
        if (change === "revised-head") {
          const [agent] = await seed.db
            .select()
            .from(agents)
            .where(eq(agents.id, f.seeded.coordinator.id));
          if (!agent?.runtimeId) throw new Error("Missing runtime session");
          await stagedWrite(
            second,
            fixture,
            "update_memory",
            { id: 1, version: `s${head.id}.1`, content: "Human knowledge" },
            { runtimeId: agent.runtimeId },
          );
        }
      } finally {
        delete stageApplyHooks.afterPhaseA;
        release.release();
        await watched;
      }
      expect(pinnedProvider).not.toHaveBeenCalled();
      expect(await documentApplications(f)).toEqual([]);
      expect(
        await env.readCommitted("SELECT state,current_revision_id FROM documents WHERE id=$1", [
          f.documentId,
        ]),
      ).toEqual([{ state: "reserved", current_revision_id: null }]);
      if (change === "unchanged") {
        expect(await running).toEqual({ outcome: "settled" });
        expect(
          await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [
            f.attempt.attemptId,
          ]),
        ).toEqual([{ state: "changes_requested" }]);
        expect(
          await env.readCommitted(
            "SELECT count(*)::int AS count FROM pending_agent_inputs WHERE task_id=$1 AND materialization IS NOT NULL",
            [f.seeded.taskId],
          ),
        ).toEqual([{ count: 1 }]);
        expect(
          (await seed.db.select().from(memoryStages).where(eq(memoryStages.id, head.id)))[0],
        ).toMatchObject({ status: "conflict", revision: 2 });
      } else {
        expect(await running).toMatchObject({ outcome: "retryable" });
        expect(
          await env.readCommitted("SELECT state FROM result_attempts WHERE id=$1", [
            f.attempt.attemptId,
          ]),
        ).toEqual([{ state: "submitted" }]);
        expect(
          await env.readCommitted(
            "SELECT count(*)::int AS count FROM pending_agent_inputs WHERE task_id=$1 AND materialization IS NOT NULL",
            [f.seeded.taskId],
          ),
        ).toEqual([{ count: 0 }]);
        expect(
          (await seed.db.select().from(memoryStages).where(eq(memoryStages.id, head.id)))[0],
        ).toMatchObject({ status: "pending", revision: 2, content: "Human knowledge" });
      }
      expect((await commandRow(f))[0]).toMatchObject({
        provider_mutation_state: "not_started",
        claim_token: null,
      });
    },
  );
});
