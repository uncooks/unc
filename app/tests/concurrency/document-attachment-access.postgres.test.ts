import { extractDirectHumanTaskRefs } from "@/lib/document-ref-ingress";
import {
  applyTaskRefAttachmentsInTransaction,
  discoverTaskRefAttachmentsInTransaction,
  prelockTaskRefAttachmentsInTransaction,
  validateTaskRefAttachmentsInTransaction,
} from "@/server/engine/task-ref-attachments";
import { expectProjectLockBeforeTaskLock } from "../helpers/postgres-lock-probes";
import type { ScaffoldResult } from "../helpers/fixtures";
import {
  formatDocumentProposalRef,
  formatTaskRef,
  parseDocumentTaskRefSource,
  parseUncRef,
} from "@/lib/unc-ref";
import { resolveAuthorizedExactDocumentSnapshot } from "@/server/engine/document-snapshots";
import {
  preDeleteTaskRetentionResults,
  prepareTaskDocumentsForRetention,
} from "@/server/db/wave1-deletion";
import {
  resolveDocumentGoalContext,
  stageProposalsAtGoalInTransaction,
} from "@/server/engine/goal-document-staging";
import { ulid } from "ulid";
import { eq, sql } from "drizzle-orm";
import { tasks, documents, documentProposals, taskRetentionClaims } from "@/server/db/schema";
import { goalPrivateDocumentProposalsSql } from "@/server/db/goal-document-provenance";
import { goalDocumentPublicationAttribution } from "@/server/engine/results/goal-document-publication";
import {
  explainMemoryQueryPlans,
  memoryQueryPlanTargets,
  planNodes,
} from "../../scripts/memory-query-plans";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { buildMcpSession } from "../helpers/fixtures";
import { resolveAuthorizedDocumentReadTarget } from "@/server/engine/document-attachments";
/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies narrow their opaque callback results */
import { afterAll, beforeAll, expect, it } from "vitest";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import type { AppDb } from "@/server/db/client";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
  updateDocumentAttachmentAccessAsHuman,
} from "@/server/engine/document-attachments";
import { createDocumentAsHuman } from "@/server/engine/documents";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

interface AttachmentFixture {
  actor: { projectId: string; userId: string };
  target: { documentId: string; taskId: string };
  membershipId: string;
  attachmentId: string;
  consumedRevisionId: string;
}

interface CommitGate {
  db: AppDb;
  /** Resolves once the transaction body finished and still holds its locks. */
  bodyDone: Promise<void>;
  commit(): void;
}

/** Run the real engine transaction, then hold it open before COMMIT. */
function gateBeforeCommit(session: PostgresSession): CommitGate {
  const done = barrier();
  const mayCommit = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          done.release();
          await mayCommit.wait;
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

describePostgres("document attachment access update", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 3100;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "document-attachment-access",
      schema: { kind: "app" },
    });
    first = await env.session("attachment first");
    second = await env.session("attachment second");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  const grantTaskRef = (db: AppDb, recipient: ScaffoldResult, source: ScaffoldResult) =>
    db.transaction(async (tx) => {
      const prepared = await discoverTaskRefAttachmentsInTransaction(tx, {
        accountId: recipient.accountId,
        projectId: recipient.projectId,
        taskId: recipient.taskId,
        actor: { kind: "human", userId: recipient.userId },
        origin: "independent",
        refs: extractDirectHumanTaskRefs({
          kind: "direct_human_message",
          normalizedText: formatTaskRef(source.projectSlug, source.taskNumber),
          urlPolicy: null,
        }),
      });
      await prelockTaskRefAttachmentsInTransaction(tx, prepared);
      const admission = await validateTaskRefAttachmentsInTransaction(
        tx,
        prepared,
        recipient.taskId,
      );
      await applyTaskRefAttachmentsInTransaction(tx, admission);
    });

  it("locks foreign projects before the shared owner batch for opposite-direction citations", async () => {
    const recipient = await scaffoldTask(first.db, { withWorker: false });
    const source = await scaffoldTask(first.db, {
      accountId: recipient.accountId,
      userId: recipient.userId,
      withWorker: false,
    });
    const left = gateBeforeCommit(first);
    const statements: string[] = [];
    const right = await env.session("reverse citation", {
      onQuery: (query) => {
        statements.push(query);
      },
    });
    const forward = grantTaskRef(left.db, recipient, source);
    const forwardSettled = Promise.allSettled([forward]);
    let reverse: Promise<void> | undefined;
    try {
      await Promise.race([left.bodyDone, forward]);
      reverse = grantTaskRef(right.db, source, recipient);
      const bothSettled = Promise.allSettled([forward, reverse]);
      expect(await env.waitUntilBlocked(right, { operation: reverse })).toContain(first.pid);
      expectProjectLockBeforeTaskLock(statements);
      left.commit();
      expect((await bothSettled).map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
    } finally {
      left.commit();
      await forwardSettled;
      if (reverse) await Promise.allSettled([reverse]);
    }
    const rows = await env.readCommitted<{ task_id: string; retention_source_task_id: string }>(
      `select task_id, retention_source_task_id from task_attachments
       where task_id in ($1, $2) and kind = 'task' order by task_id`,
      [recipient.taskId, source.taskId],
    );
    expect(rows).toEqual(
      [
        { task_id: recipient.taskId, retention_source_task_id: source.taskId },
        { task_id: source.taskId, retention_source_task_id: recipient.taskId },
      ].sort((a, b) => a.task_id.localeCompare(b.task_id)),
    );
  });

  it("rechecks the exact source's live retention claim after waiting for its task lock", async () => {
    const recipient = await scaffoldTask(first.db, { withWorker: false });
    const source = await scaffoldTask(first.db, {
      accountId: recipient.accountId,
      userId: recipient.userId,
      withWorker: false,
    });
    const gate = gateBeforeCommit(first);
    const enroll = gate.db.transaction(async (tx) => {
      await tx
        .update(tasks)
        .set({
          taskDataRetentionClaimToken: "test-citation-claim",
          taskDataRetentionClaimUntil: sql`clock_timestamp() + interval '10 minutes'`,
        })
        .where(eq(tasks.id, source.taskId));
      await tx
        .insert(taskRetentionClaims)
        .values({ taskId: source.taskId, token: "test-citation-claim" });
    });
    const enrolled = Promise.allSettled([enroll]);
    let attaching: Promise<void> | undefined;
    try {
      await Promise.race([gate.bodyDone, enroll]);
      attaching = grantTaskRef(second.db, recipient, source);
      const check = expect(attaching).rejects.toThrow("endpoint is being retained");
      expect(await env.waitUntilBlocked(second, { operation: attaching })).toContain(first.pid);
      gate.commit();
      await check;
    } finally {
      gate.commit();
      await enrolled;
      if (attaching) await Promise.allSettled([attaching]);
    }
    expect(
      await env.readCommitted("select id from task_attachments where task_id = $1", [
        recipient.taskId,
      ]),
    ).toEqual([]);
  });

  async function fixture(): Promise<AttachmentFixture> {
    taskNumber += 1;
    const task = await scaffoldTask(first.db, {
      taskNumber,
      taskSlug: `attachment-access-${taskNumber}`,
      withWorker: false,
    });
    const actor = { projectId: task.projectId, userId: task.userId };
    const document = await createDocumentAsHuman(first.db, actor, {
      placement: "library",
      title: `Access race ${taskNumber}`,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Access race",
      rationale: "Create an attachment access race fixture.",
    });
    const target = { documentId: document.id, taskId: task.taskId };
    const granted = await grantDocumentAttachmentAsHuman(first.db, actor, {
      ...target,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "read",
    });
    return {
      actor,
      target,
      membershipId: task.membershipId,
      attachmentId: granted.attachment.id,
      consumedRevisionId: document.revision.id,
    };
  }

  async function attachmentRow(attachmentId: string) {
    return env.readCommitted<{
      role: string;
      agent_access: string;
      consumed_revision_id: string;
      revoked: boolean;
    }>(
      `select role, agent_access, consumed_revision_id, revoked_at is not null as revoked
       from task_attachments where id = $1`,
      [attachmentId],
    );
  }

  async function attachmentOperations(taskId: string) {
    const rows = await env.readCommitted<{ operation: string }>(
      `select payload->>'operation' as operation from events
       where task_id = $1 and event_type = 'TaskDocumentAttachmentChanged'
       order by id`,
      [taskId],
    );
    return rows.map((row) => row.operation);
  }

  it("refuses an access update that waited behind a committed revoke", async () => {
    const f = await fixture();
    const gate = gateBeforeCommit(first);
    const revoke = revokeDocumentAttachmentAsHuman(gate.db, f.actor, f.target);
    await gate.bodyDone;

    const update = updateDocumentAttachmentAccessAsHuman(second.db, f.actor, {
      ...f.target,
      role: "dependency",
      agentAccess: "edit",
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    const refused = expect(update).rejects.toThrow(/attachment not found/i);
    gate.commit();
    await revoke;
    await refused;
    expect(await attachmentRow(f.attachmentId)).toEqual([
      {
        role: "reference",
        agent_access: "read",
        consumed_revision_id: f.consumedRevisionId,
        revoked: true,
      },
    ]);
    expect(await attachmentOperations(f.target.taskId)).toEqual(["grant", "revoke"]);
  });

  it("lets a waiting revoke retire the attachment an access update committed", async () => {
    const f = await fixture();
    const gate = gateBeforeCommit(first);
    const update = updateDocumentAttachmentAccessAsHuman(gate.db, f.actor, {
      ...f.target,
      role: "dependency",
      agentAccess: "edit",
    });
    await gate.bodyDone;

    const revoke = revokeDocumentAttachmentAsHuman(second.db, f.actor, f.target);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    gate.commit();

    await expect(update).resolves.toMatchObject({ changed: true });
    await expect(revoke).resolves.toMatchObject({ changed: true });
    expect(await attachmentRow(f.attachmentId)).toEqual([
      {
        role: "dependency",
        agent_access: "edit",
        consumed_revision_id: f.consumedRevisionId,
        revoked: true,
      },
    ]);
    expect(await attachmentOperations(f.target.taskId)).toEqual(["grant", "access", "revoke"]);
  });

  it("refuses an access update that waited behind a committed membership removal", async () => {
    const f = await fixture();
    await first.query("begin");
    await first.query("delete from members where id = $1", [f.membershipId]);

    const update = updateDocumentAttachmentAccessAsHuman(second.db, f.actor, {
      ...f.target,
      role: "dependency",
      agentAccess: "edit",
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    const refused = expect(update).rejects.toThrow(/attachment task not found|document not found/i);
    await first.query("commit");
    await refused;
    expect(await attachmentRow(f.attachmentId)).toEqual([
      {
        role: "reference",
        agent_access: "read",
        consumed_revision_id: f.consumedRevisionId,
        revoked: false,
      },
    ]);
    expect(await attachmentOperations(f.target.taskId)).toEqual(["grant"]);
  });
  it("reads an inherited document while another transaction holds the goal task FOR UPDATE", async () => {
    taskNumber += 1;
    const child = await scaffoldTask(first.db, { taskNumber, withWorker: false });
    const goalId = ulid();
    await createTaskWithLifecycle(first.db, {
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: child.projectId,
        number: taskNumber + 1,
        slug: "document-read-goal",
        title: "Goal",
        content: "",
        kind: "goal",
        createdBy: child.userId,
        workflowId: child.workflowId,
        deliveryCode: "not_required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: child.projectId },
    });
    await first.db
      .update(tasks)
      .set({ goalTaskId: goalId, parentTaskId: goalId, relatedTaskId: goalId })
      .where(eq(tasks.id, child.taskId));
    const actor = { projectId: child.projectId, userId: child.userId };
    const document = await createDocumentAsHuman(first.db, actor, {
      placement: "library",
      title: "Goal read",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "private",
      rationale: "lock regression",
    });
    await grantDocumentAttachmentAsHuman(first.db, actor, {
      documentId: document.id,
      taskId: goalId,
      revisionId: document.revision.id,
      role: "reference",
      agentAccess: "edit",
    });
    await first.query("begin");
    try {
      await first.query("select id from tasks where id = $1 for update", [goalId]);
      const target = await second.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '500ms'`);
        return resolveAuthorizedDocumentReadTarget(
          tx,
          buildMcpSession(child, "coordinator"),
          document.wire,
          { lock: true },
        );
      });
      expect(target.effectiveAccess).toBe("edit");
      expect(target.effectiveAttachment?.goal?.taskId).toBe(goalId);
    } finally {
      await first.query("rollback");
    }
  });
  it.each(["purge", "tombstone"] as const)(
    "refuses an exact reader blocked behind private-source retention (%s)",
    async (mode) => {
      taskNumber += 2;
      const outsider = await scaffoldTask(first.db, { taskNumber, withWorker: false });
      const goalId = ulid();
      await createTaskWithLifecycle(first.db, {
        task: withTaskExecutionPolicy({
          id: goalId,
          projectId: outsider.projectId,
          number: taskNumber + 1,
          slug: `retention-goal-${taskNumber}`,
          title: "Goal",
          content: "",
          kind: "goal",
          createdBy: outsider.userId,
          workflowId: outsider.workflowId,
          deliveryCode: "not_required",
          resultRequirement: "required",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: outsider.projectId },
      });
      const document = await createDocumentAsHuman(
        first.db,
        {
          projectId: outsider.projectId,
          userId: outsider.userId,
        },
        {
          placement: "library",
          title: "Public",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "public body",
          rationale: "retention fixture",
        },
      );
      const proposalId = ulid();
      const proposal = {
        id: proposalId,
        accountId: outsider.accountId,
        documentProjectId: outsider.projectId,
        documentId: document.id,
        number: 1,
        taskProjectId: outsider.projectId,
        taskId: goalId,
        taskCycle: 1,
        rootProposalId: proposalId,
        baseRevisionId: document.revision.id,
        title: "Private",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        canonicalMarkdown: "never disclose this private body",
        contentHash: "private",
        rationale: "private rationale",
        createdByAgentWireName: "coordinator",
      };
      await first.db.insert(documentProposals).values(proposal);
      const goal = await resolveDocumentGoalContext(first.db, goalId);
      if (!goal) throw new Error("goal missing");
      await first.db.transaction((tx) =>
        stageProposalsAtGoalInTransaction(tx, {
          goal,
          proposalIds: [proposalId],
        }),
      );
      if (mode === "tombstone") {
        await first.db.insert(documentProposals).values({
          ...proposal,
          id: ulid(),
          number: 2,
          taskId: outsider.taskId,
          canonicalMarkdown: "ordinary survivor",
          title: "Survivor",
        });
      }
      const documentRef = parseUncRef(document.wire);
      if (documentRef?.kind !== "document") throw new Error("document ref missing");
      const ref = parseDocumentTaskRefSource(
        formatDocumentProposalRef(
          outsider.projectSlug,
          documentRef.documentSequence,
          1,
          document.revision.version,
        ),
      );
      if (!ref) throw new Error("exact ref missing");
      const fenced = barrier();
      const purge = barrier();
      const retention = first.db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, goalId)).for("update");
        await tx
          .select({ id: documents.id })
          .from(documents)
          .where(eq(documents.id, document.id))
          .for("update");
        fenced.release();
        await purge.wait;
        await preDeleteTaskRetentionResults(tx, [goalId]);
        await prepareTaskDocumentsForRetention(tx, {
          projectId: outsider.projectId,
          taskId: goalId,
        });
        await tx.delete(tasks).where(eq(tasks.id, goalId));
      });
      const retentionSettled = Promise.allSettled([retention]);
      await fenced.wait;
      const read = resolveAuthorizedExactDocumentSnapshot(
        second.db,
        buildMcpSession(outsider, "coordinator"),
        ref,
      );
      const readSettled = Promise.allSettled([read]);
      try {
        expect(await env.waitUntilBlocked(second, { operation: read })).toContain(first.pid);
      } finally {
        purge.release();
      }
      expect(await retentionSettled).toMatchObject([{ status: "fulfilled" }]);
      expect(await readSettled).toMatchObject([
        { status: "rejected", reason: { message: "document source is unavailable" } },
      ]);
      const rows = await env.readCommitted<{ canonical_markdown: string }>(
        "select canonical_markdown from document_proposals where id = $1",
        [proposalId],
      );
      expect(rows).toEqual(mode === "purge" ? [] : [{ canonical_markdown: "" }]);
    },
  );

  it("resolves staged provenance and attribution through the staged-event index", async () => {
    taskNumber += 2;
    const owner = await scaffoldTask(first.db, { taskNumber, withWorker: false });
    const goalId = ulid();
    await createTaskWithLifecycle(first.db, {
      task: withTaskExecutionPolicy({
        id: goalId,
        projectId: owner.projectId,
        number: taskNumber + 1,
        slug: `staged-index-goal-${taskNumber}`,
        title: "Goal",
        content: "",
        kind: "goal",
        createdBy: owner.userId,
        workflowId: owner.workflowId,
        deliveryCode: "not_required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "browser",
      receipt: { scope: "project", scopeId: owner.projectId },
    });
    const document = await createDocumentAsHuman(
      first.db,
      { projectId: owner.projectId, userId: owner.userId },
      {
        placement: "library",
        title: "Indexed",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "body",
        rationale: "staged index fixture",
      },
    );
    const proposalId = ulid();
    await first.db.insert(documentProposals).values({
      id: proposalId,
      accountId: owner.accountId,
      documentProjectId: owner.projectId,
      documentId: document.id,
      number: 1,
      taskProjectId: owner.projectId,
      taskId: goalId,
      taskCycle: 1,
      rootProposalId: proposalId,
      baseRevisionId: document.revision.id,
      title: "Staged",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      canonicalMarkdown: "staged body",
      contentHash: "staged",
      rationale: "staged rationale",
      createdByAgentWireName: "worker",
    });
    const goal = await resolveDocumentGoalContext(first.db, goalId);
    if (!goal) throw new Error("goal missing");
    await first.db.transaction((tx) =>
      stageProposalsAtGoalInTransaction(tx, { goal, proposalIds: [proposalId] }),
    );
    // Other documents' staged facts and chat volume around the one that matters.
    await first.query(
      `INSERT INTO events (id, task_id, event_type, source, payload)
       SELECT lpad((40000000 + g)::text, 26, '0'), $1, 'GoalDocumentProposalStaged', 'system',
         jsonb_build_object('type', 'GoalDocumentProposalStaged', 'documentId', 'other-doc-' || g,
           'proposalId', 'other-proposal-' || g)
       FROM generate_series(1, 300) g`,
      [goalId],
    );
    await first.query(
      `INSERT INTO events (id, task_id, event_type, source, payload)
       SELECT lpad((41000000 + g)::text, 26, '0'), $1, 'AgentMessage', 'agent',
         jsonb_build_object('type', 'AgentMessage', 'text', repeat('x', 300))
       FROM generate_series(1, 50000) g`,
      [owner.taskId],
    );
    // Without a head, only the staged event can supply provenance.
    await first.query("DELETE FROM goal_document_heads WHERE document_id = $1", [document.id]);
    await first.query("ANALYZE events, goal_document_heads, document_proposals");

    const reader = env.pool(1);
    const provenance = await first.db.execute(
      goalPrivateDocumentProposalsSql({ documentId: document.id, proposalId }),
    );
    expect(provenance.rows).toEqual([
      { goal_task_id: goalId, proposal_id: proposalId, document_id: document.id },
    ]);
    const proposal = { id: proposalId, documentId: document.id, createdByAgentWireName: "worker" };
    const attribution = await goalDocumentPublicationAttribution(first.db, proposal, {
      sourceTaskNumber: null,
      sourceTaskTitle: null,
    });
    expect(attribution).toEqual({
      creatorWireName: "worker",
      sourceTaskNumber: taskNumber + 1,
      sourceTaskTitle: "Goal",
    });

    expect((await memoryQueryPlanTargets(reader)).proposal).not.toBeNull();
    const plans = await explainMemoryQueryPlans(reader, {
      healthProjectIds: [],
      dreamProjectId: null,
      proposal,
    });
    expect(plans.map((plan) => plan.statement)).toEqual(["staged provenance", "attribution"]);
    const keys = [["'documentId'"], ["'documentId'", "'proposalId'"]];
    for (const [index, plan] of plans.entries()) {
      expect(plan.problems, plan.sql).toEqual([]);
      const nodes = planNodes(plan.root);
      const probe = nodes.find(
        (n) => n["Index Name"] === "events_goal_document_proposal_staged_idx",
      );
      if (!probe) throw new Error(`staged-event index unused: ${plan.sql}`);
      expect(probe["Actual Rows"]).toBeGreaterThanOrEqual(1);
      for (const key of keys[index] ?? []) expect(probe["Index Cond"]).toContain(key);
      const eventBlocks = nodes
        .filter(
          (n) =>
            n["Relation Name"] === "events" ||
            n["Index Name"] === "events_goal_document_proposal_staged_idx",
        )
        .map((n) => (n["Shared Hit Blocks"] ?? 0) + (n["Shared Read Blocks"] ?? 0));
      expect(Math.max(...eventBlocks)).toBeLessThanOrEqual(20);
    }
  });
});
